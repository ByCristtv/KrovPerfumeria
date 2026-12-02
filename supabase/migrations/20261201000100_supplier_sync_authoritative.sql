-- ============================================================================
-- 20261201000100_supplier_sync_authoritative.sql
-- Supplier inventory integration, follow-up (owner feedback, 2026-12-01):
--
--   A. The sync is the source of truth for a LINKED bottle.
--      get_supplier_offers now also answers for linked variants the sync says
--      are OUT (no sellable units, or no longer in the supplier's catalog), with
--      a new column `supplier_state`:
--        'available'  sellable_units > 0   -> sold through the cart
--        'out'        sellable_units = 0   -> sold out, whatever the manual
--                                             "Por encargo" flag says
--      Only a verdict the sync can actually give is returned: with the
--      integration off, in shadow mode, selling disabled, the data stale, the
--      link switched off or the margin rule refusing, the variant is NOT
--      returned and the storefront keeps the manual flag exactly as before.
--      (A changed RETURNS TABLE needs DROP + CREATE; grants are re-applied.)
--
--   B. A sync can be started by checkout (trigger 'checkout').
--      When a customer continues to payment with supplier units in the cart
--      and the last applied catalog is older than
--      suppliers.checkout_refresh_minutes (default 10, 0 = off), the app asks
--      for one sync first. The database decides, under the supplier row lock:
--        - the usual switches, pause and single-run lease;
--        - 'not_selling' unless supplier selling is live (no point otherwise);
--        - 'fresh' when the catalog is already recent enough;
--        - 'rate_limited' when ANY run started in the last 2 minutes, so a
--          burst of checkouts is at most one supplier request every 2 minutes.
--      supplier_checkout_refresh_targets(items) tells the app which suppliers
--      a cart needs refreshed (service role only).
--
-- Apply after 20261130000400. Idempotent; safe to re-run.
-- ============================================================================


-- ════════════════════════════════════════════════════════════════════════════
-- 0. Pre-flight
-- ════════════════════════════════════════════════════════════════════════════
DO $$
BEGIN
  IF to_regprocedure('public.admin_update_supplier_settings(uuid,jsonb)') IS NULL
     OR to_regprocedure('public.supplier_variant_offer(uuid,numeric)') IS NULL THEN
    RAISE EXCEPTION 'Apply 20261130000100 .. 20261130000400 first.';
  END IF;
END $$;


-- ════════════════════════════════════════════════════════════════════════════
-- 1. Schema: the checkout freshness setting + the 'checkout' trigger
-- ════════════════════════════════════════════════════════════════════════════
ALTER TABLE public.suppliers
  ADD COLUMN IF NOT EXISTS checkout_refresh_minutes INT NOT NULL DEFAULT 10;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_suppliers_checkout_refresh') THEN
    ALTER TABLE public.suppliers ADD CONSTRAINT chk_suppliers_checkout_refresh
      CHECK (checkout_refresh_minutes BETWEEN 0 AND 240);
  END IF;
END $$;

COMMENT ON COLUMN public.suppliers.checkout_refresh_minutes IS
  'Checkout with supplier units syncs first when the applied catalog is older than this. 0 = never.';

ALTER TABLE public.supplier_sync_runs DROP CONSTRAINT IF EXISTS chk_supplier_runs_values;
ALTER TABLE public.supplier_sync_runs ADD CONSTRAINT chk_supplier_runs_values CHECK (
      trigger IN ('cron', 'manual', 'dry_run', 'checkout')
  AND status  IN ('running', 'succeeded', 'failed', 'quarantined', 'blocked', 'dry_run')
  AND (error_message IS NULL OR char_length(error_message) <= 500)
  AND (applied = FALSE OR status = 'succeeded')
);


-- ════════════════════════════════════════════════════════════════════════════
-- 2. begin_supplier_sync: + 'checkout'
-- ════════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION public.begin_supplier_sync(
  p_supplier_code TEXT,
  p_trigger       TEXT,
  p_actor         UUID DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  s                 public.suppliers%ROWTYPE;
  v_run_id          UUID;
  v_previous        JSONB;
  c_lease           CONSTANT INTERVAL := interval '10 minutes';
  c_manual_cooldown CONSTANT INTERVAL := interval '2 minutes';
BEGIN
  IF p_trigger IS NULL OR p_trigger NOT IN ('cron', 'manual', 'dry_run', 'checkout') THEN
    RAISE EXCEPTION 'begin_supplier_sync: invalid trigger %', p_trigger;
  END IF;

  SELECT * INTO s FROM public.suppliers WHERE code = p_supplier_code FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('started', false, 'reason', 'unknown_supplier');
  END IF;

  -- A worker that died mid-run leaves a 'running' row behind. Close it so the
  -- lease frees itself instead of blocking every later run.
  UPDATE public.supplier_sync_runs
     SET status        = 'failed',
         finished_at   = now(),
         error_code    = 'lease_expired',
         error_message = 'The run did not finish before its lease expired.'
   WHERE supplier_id = s.id
     AND status = 'running'
     AND lease_expires_at < now();

  -- A dry run (fetch + parse + validate, never applied) is how the owner
  -- investigates the portal before enabling anything, so it does not need
  -- is_enabled / sync_enabled. It does respect a pause: after an auth failure
  -- or a block NOTHING talks to the supplier until an admin resumes.
  IF p_trigger <> 'dry_run' AND NOT s.is_enabled THEN
    RETURN jsonb_build_object('started', false, 'reason', 'disabled');
  END IF;
  IF p_trigger <> 'dry_run' AND NOT s.sync_enabled THEN
    RETURN jsonb_build_object('started', false, 'reason', 'sync_disabled');
  END IF;
  IF s.sync_paused_reason IS NOT NULL THEN
    RETURN jsonb_build_object('started', false, 'reason', 'paused',
                              'paused_reason', s.sync_paused_reason);
  END IF;
  IF EXISTS (SELECT 1 FROM public.supplier_sync_runs
              WHERE supplier_id = s.id AND status = 'running') THEN
    RETURN jsonb_build_object('started', false, 'reason', 'already_running');
  END IF;

  IF p_trigger = 'cron' THEN
    -- The scheduler may fire more often than the cadence; the cadence lives
    -- here, in suppliers.sync_interval_minutes. One minute of slack keeps a
    -- scheduler that fires slightly early from skipping a whole cycle.
    IF s.last_attempt_at IS NOT NULL
       AND s.last_attempt_at > now() - make_interval(mins => s.sync_interval_minutes - 1) THEN
      RETURN jsonb_build_object('started', false, 'reason', 'not_due');
    END IF;
  ELSIF p_trigger = 'checkout' THEN
    -- Only worth a supplier request when supplier units can actually be sold.
    IF s.shadow_mode OR NOT s.purchasing_enabled OR s.checkout_refresh_minutes = 0 THEN
      RETURN jsonb_build_object('started', false, 'reason', 'not_selling');
    END IF;
    IF s.last_success_fetched_at IS NOT NULL
       AND s.last_success_fetched_at > now() - make_interval(mins => s.checkout_refresh_minutes) THEN
      RETURN jsonb_build_object('started', false, 'reason', 'fresh');
    END IF;
    -- Customers can arrive in bursts; the supplier sees at most one request
    -- burst every two minutes from checkout, whatever ran before it.
    IF s.last_attempt_at IS NOT NULL AND s.last_attempt_at > now() - c_manual_cooldown THEN
      RETURN jsonb_build_object('started', false, 'reason', 'rate_limited');
    END IF;
  ELSE
    -- Manual and dry runs: never more than one supplier request burst every
    -- two minutes, whoever asks.
    IF (s.last_manual_attempt_at IS NOT NULL AND s.last_manual_attempt_at > now() - c_manual_cooldown)
       OR (s.last_attempt_at IS NOT NULL AND s.last_attempt_at > now() - c_manual_cooldown) THEN
      RETURN jsonb_build_object('started', false, 'reason', 'rate_limited');
    END IF;
  END IF;

  INSERT INTO public.supplier_sync_runs (supplier_id, trigger, status, lease_expires_at, triggered_by)
  VALUES (s.id, p_trigger, 'running', now() + c_lease, p_actor)
  RETURNING id INTO v_run_id;

  UPDATE public.suppliers
     SET last_attempt_at        = now(),
         last_manual_attempt_at = CASE WHEN p_trigger IN ('manual', 'dry_run') THEN now() ELSE last_manual_attempt_at END
   WHERE id = s.id;

  -- What the last APPLIED snapshot looked like, for the app's anomaly checks.
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'external_id', sp.external_id,
           'qty',         sp.reported_qty,
           'mapped',      EXISTS (SELECT 1 FROM public.supplier_product_links l
                                   WHERE l.supplier_product_id = sp.id AND l.removed_at IS NULL)
         )), '[]'::jsonb)
    INTO v_previous
    FROM public.supplier_products sp
   WHERE sp.supplier_id = s.id AND sp.is_listed;

  RETURN jsonb_build_object(
    'started',     true,
    'run_id',      v_run_id,
    'supplier_id', s.id,
    'trigger',     p_trigger,
    'config', jsonb_build_object(
      'min_catalog_rows',            s.min_catalog_rows,
      'max_catalog_drop_pct',        s.max_catalog_drop_pct,
      'max_catalog_growth_pct',      s.max_catalog_growth_pct,
      'max_mapped_zeroed_pct',       s.max_mapped_zeroed_pct,
      'max_zero_share_increase_pts', s.max_zero_share_increase_pts,
      'max_reported_qty',            s.max_reported_qty,
      'max_invalid_row_pct',         s.max_invalid_row_pct,
      'max_snapshot_age_minutes',    s.max_snapshot_age_minutes
    ),
    'previous', jsonb_build_object(
      'row_count', s.last_success_row_count,
      'items',     v_previous
    )
  );
END;
$$;


-- ════════════════════════════════════════════════════════════════════════════
-- 3. supplier_checkout_refresh_targets: which suppliers this cart needs fresh
-- ════════════════════════════════════════════════════════════════════════════
-- p_items: [{ variant_id, quantity }] (the checkout payload's items).
-- A supplier is returned when some line asks for MORE than KROV's own bottles
-- of a variant linked to it, supplier selling is live, and its applied catalog
-- is older than checkout_refresh_minutes. Read-only; malformed lines are
-- ignored (place_order validates the payload for real).
CREATE OR REPLACE FUNCTION public.supplier_checkout_refresh_targets(p_items JSONB)
RETURNS TABLE (supplier_code TEXT)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH lines AS (
    SELECT (e->>'variant_id')::uuid AS variant_id,
           SUM((e->>'quantity')::int)  AS quantity
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_items) = 'array' THEN p_items ELSE '[]'::jsonb END) e
     WHERE (e->>'variant_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       AND (e->>'quantity') ~ '^[0-9]{1,4}$'
     GROUP BY 1
  )
  SELECT DISTINCT s.code
    FROM lines
    JOIN public.product_variants       pv ON pv.id = lines.variant_id
    JOIN public.supplier_product_links l  ON l.variant_id = pv.id AND l.removed_at IS NULL AND l.selling_enabled
    JOIN public.supplier_products      sp ON sp.id = l.supplier_product_id
    JOIN public.suppliers              s  ON s.id  = sp.supplier_id
   WHERE pv.product_type::text IN ('full_size', 'set')
     AND lines.quantity > GREATEST(pv.stock, 0)
     AND s.is_enabled AND s.sync_enabled AND s.purchasing_enabled AND NOT s.shadow_mode
     AND s.sync_paused_reason IS NULL
     AND s.checkout_refresh_minutes > 0
     AND (s.last_success_fetched_at IS NULL
          OR s.last_success_fetched_at <= now() - make_interval(mins => s.checkout_refresh_minutes));
$$;


-- ════════════════════════════════════════════════════════════════════════════
-- 4. get_supplier_offers: + supplier_state, + 'out' rows for linked variants
-- ════════════════════════════════════════════════════════════════════════════
DROP FUNCTION IF EXISTS public.get_supplier_offers(UUID[]);

CREATE FUNCTION public.get_supplier_offers(p_variant_ids UUID[])
RETURNS TABLE (variant_id UUID, sellable_units INT, delivery_note TEXT, supplier_state TEXT)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_variant_ids IS NULL OR cardinality(p_variant_ids) = 0 THEN
    RETURN;
  END IF;
  IF cardinality(p_variant_ids) > 500 THEN
    RAISE EXCEPTION 'get_supplier_offers: at most 500 variant ids per call';
  END IF;

  -- Only verdicts the sync itself gives. Everything else (integration off,
  -- shadow mode, selling off, stale data, link off, margin) returns no row,
  -- so the storefront falls back to the manual flag.
  RETURN QUERY
    SELECT ids.id,
           o.sellable_units,
           CASE WHEN o.sellable_units > 0 THEN o.delivery_note END,
           CASE WHEN o.sellable_units > 0 THEN 'available' ELSE 'out' END
      FROM (SELECT DISTINCT unnest(p_variant_ids) AS id) ids
      JOIN public.supplier_product_links l
        ON l.variant_id = ids.id AND l.removed_at IS NULL
     CROSS JOIN LATERAL public.supplier_variant_offer(ids.id, NULL) o
     WHERE o.sellable_units > 0
        OR o.reason IN ('no_units', 'not_listed');
END;
$$;


-- ════════════════════════════════════════════════════════════════════════════
-- 5. admin_update_supplier_settings: + checkout_refresh_minutes
-- ════════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION public.admin_update_supplier_settings(
  p_supplier_id UUID,
  p_settings    JSONB
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  p        JSONB := COALESCE(p_settings, '{}'::jsonb);
  v_key    TEXT;
  v_bools  CONSTANT TEXT[] := ARRAY['is_enabled', 'sync_enabled', 'shadow_mode', 'purchasing_enabled'];
  v_ints   CONSTANT TEXT[] := ARRAY['sync_interval_minutes', 'max_snapshot_age_minutes',
                                    'safety_buffer_units', 'max_units_per_product',
                                    'min_catalog_rows', 'max_reported_qty', 'max_auth_failures',
                                    'checkout_refresh_minutes'];
  v_nums   CONSTANT TEXT[] := ARRAY['max_catalog_drop_pct', 'max_catalog_growth_pct',
                                    'max_mapped_zeroed_pct', 'max_zero_share_increase_pts',
                                    'max_invalid_row_pct'];
  v_row    public.suppliers%ROWTYPE;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Insufficient privilege' USING ERRCODE = '42501';
  END IF;
  IF jsonb_typeof(p) <> 'object' THEN
    RAISE EXCEPTION 'settings must be a JSON object';
  END IF;

  FOR v_key IN SELECT jsonb_object_keys(p) LOOP
    IF v_key = ANY (v_bools) THEN
      IF jsonb_typeof(p->v_key) <> 'boolean' THEN
        RAISE EXCEPTION 'setting % must be true or false', v_key;
      END IF;
    ELSIF v_key = ANY (v_ints) THEN
      IF jsonb_typeof(p->v_key) <> 'number' OR (p->>v_key) !~ '^-?[0-9]+$' THEN
        RAISE EXCEPTION 'setting % must be a whole number', v_key;
      END IF;
    ELSIF v_key = ANY (v_nums) THEN
      IF jsonb_typeof(p->v_key) <> 'number' THEN
        RAISE EXCEPTION 'setting % must be a number', v_key;
      END IF;
    ELSIF v_key = 'min_margin_pct' THEN
      IF jsonb_typeof(p->v_key) NOT IN ('number', 'null') THEN
        RAISE EXCEPTION 'setting min_margin_pct must be a number or null';
      END IF;
    ELSIF v_key = 'delivery_note' THEN
      IF jsonb_typeof(p->v_key) NOT IN ('string', 'null') THEN
        RAISE EXCEPTION 'setting delivery_note must be text or null';
      END IF;
    ELSE
      RAISE EXCEPTION 'unknown setting %', v_key;
    END IF;
  END LOOP;

  UPDATE public.suppliers SET
    is_enabled                  = CASE WHEN p ? 'is_enabled'         THEN (p->>'is_enabled')::boolean         ELSE is_enabled END,
    sync_enabled                = CASE WHEN p ? 'sync_enabled'       THEN (p->>'sync_enabled')::boolean       ELSE sync_enabled END,
    shadow_mode                 = CASE WHEN p ? 'shadow_mode'        THEN (p->>'shadow_mode')::boolean        ELSE shadow_mode END,
    purchasing_enabled          = CASE WHEN p ? 'purchasing_enabled' THEN (p->>'purchasing_enabled')::boolean ELSE purchasing_enabled END,
    sync_interval_minutes       = CASE WHEN p ? 'sync_interval_minutes'    THEN (p->>'sync_interval_minutes')::int    ELSE sync_interval_minutes END,
    max_snapshot_age_minutes    = CASE WHEN p ? 'max_snapshot_age_minutes' THEN (p->>'max_snapshot_age_minutes')::int ELSE max_snapshot_age_minutes END,
    safety_buffer_units         = CASE WHEN p ? 'safety_buffer_units'      THEN (p->>'safety_buffer_units')::int      ELSE safety_buffer_units END,
    max_units_per_product       = CASE WHEN p ? 'max_units_per_product'    THEN (p->>'max_units_per_product')::int    ELSE max_units_per_product END,
    min_catalog_rows            = CASE WHEN p ? 'min_catalog_rows'         THEN (p->>'min_catalog_rows')::int         ELSE min_catalog_rows END,
    max_reported_qty            = CASE WHEN p ? 'max_reported_qty'         THEN (p->>'max_reported_qty')::int         ELSE max_reported_qty END,
    max_auth_failures           = CASE WHEN p ? 'max_auth_failures'        THEN (p->>'max_auth_failures')::int        ELSE max_auth_failures END,
    checkout_refresh_minutes    = CASE WHEN p ? 'checkout_refresh_minutes' THEN (p->>'checkout_refresh_minutes')::int ELSE checkout_refresh_minutes END,
    max_catalog_drop_pct        = CASE WHEN p ? 'max_catalog_drop_pct'        THEN (p->>'max_catalog_drop_pct')::numeric        ELSE max_catalog_drop_pct END,
    max_catalog_growth_pct      = CASE WHEN p ? 'max_catalog_growth_pct'      THEN (p->>'max_catalog_growth_pct')::numeric      ELSE max_catalog_growth_pct END,
    max_mapped_zeroed_pct       = CASE WHEN p ? 'max_mapped_zeroed_pct'       THEN (p->>'max_mapped_zeroed_pct')::numeric       ELSE max_mapped_zeroed_pct END,
    max_zero_share_increase_pts = CASE WHEN p ? 'max_zero_share_increase_pts' THEN (p->>'max_zero_share_increase_pts')::numeric ELSE max_zero_share_increase_pts END,
    max_invalid_row_pct         = CASE WHEN p ? 'max_invalid_row_pct'         THEN (p->>'max_invalid_row_pct')::numeric         ELSE max_invalid_row_pct END,
    min_margin_pct              = CASE WHEN p ? 'min_margin_pct'  THEN (p->>'min_margin_pct')::numeric ELSE min_margin_pct END,
    delivery_note               = CASE WHEN p ? 'delivery_note'   THEN NULLIF(btrim(p->>'delivery_note'), '') ELSE delivery_note END
  WHERE id = p_supplier_id
  RETURNING * INTO v_row;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'supplier % does not exist', p_supplier_id;
  END IF;

  RETURN to_jsonb(v_row);
END;
$$;


-- ════════════════════════════════════════════════════════════════════════════
-- 6. Grants (DROP above lost get_supplier_offers' grants; the rest re-asserted)
-- ════════════════════════════════════════════════════════════════════════════
REVOKE ALL ON FUNCTION public.begin_supplier_sync(TEXT, TEXT, UUID)            FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.supplier_checkout_refresh_targets(JSONB)         FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_supplier_offers(UUID[])                      FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_update_supplier_settings(UUID, JSONB)      FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.begin_supplier_sync(TEXT, TEXT, UUID)         TO service_role;
GRANT EXECUTE ON FUNCTION public.supplier_checkout_refresh_targets(JSONB)      TO service_role;
GRANT EXECUTE ON FUNCTION public.get_supplier_offers(UUID[])                   TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_update_supplier_settings(UUID, JSONB)   TO authenticated;


-- ============================================================================
-- VERIFICATION (run after applying)
-- ============================================================================
-- 1. New column + trigger value:
--    SELECT code, checkout_refresh_minutes FROM public.suppliers;              -- eclipse | 10
--    SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'chk_supplier_runs_values';
--                                                                              -- contains 'checkout'
-- 2. Grants (expect: true, false, false):
--    SELECT has_function_privilege('anon', 'public.get_supplier_offers(uuid[])', 'EXECUTE'),
--           has_function_privilege('anon', 'public.supplier_checkout_refresh_targets(jsonb)', 'EXECUTE'),
--           has_function_privilege('authenticated', 'public.begin_supplier_sync(text,text,uuid)', 'EXECUTE');
-- 3. What the storefront now sees per linked variant:
--    SELECT o.supplier_state, count(*)
--      FROM public.get_supplier_offers(ARRAY(SELECT variant_id FROM public.supplier_product_links
--                                             WHERE removed_at IS NULL LIMIT 500)) o
--     GROUP BY 1;
-- 4. Behaviour: supabase/tests/20261130000100_supplier_inventory_test.sql (S17-S18)
-- ============================================================================
