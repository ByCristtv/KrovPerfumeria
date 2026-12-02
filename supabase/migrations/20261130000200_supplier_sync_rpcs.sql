-- ============================================================================
-- 20261130000200_supplier_sync_rpcs.sql
-- Supplier inventory integration, step 2 of 4: the synchronization contract.
-- ----------------------------------------------------------------------------
-- The fetcher (lib/suppliers/**) talks to the database ONLY through these
-- functions, all SECURITY DEFINER and executable by service_role alone:
--
--   begin_supplier_sync(code, trigger, actor)   take the lease, or say why not
--   apply_supplier_snapshot(run, items, meta)   validate AGAIN and apply the
--                                               whole snapshot in one
--                                               transaction, or quarantine it
--   finish_supplier_sync(run, status, details)  record any outcome that is not
--                                               an applied snapshot
--   claim_supplier_alert / resolve_supplier_alerts   deduplicated alerting
--
-- FAILURE IS NEVER "OUT OF STOCK"
--   Only apply_supplier_snapshot changes supplier_products, and only after the
--   snapshot passed every check. A failed, blocked, quarantined or dry run
--   leaves the last applied catalog exactly as it was; the storefront then
--   stops selling on it by itself once it is older than
--   suppliers.max_snapshot_age_minutes (step 3).
--
-- THE LEASE
--   uq_supplier_runs_one_running (step 1) allows one 'running' run per
--   supplier. begin_supplier_sync expires an abandoned lease (lease_expires_at
--   in the past) before taking a new one, so a crashed worker cannot block the
--   sync forever. The supplier row is locked FOR UPDATE meanwhile, so two
--   concurrent begin calls cannot both pass the checks.
--
-- Idempotent (CREATE OR REPLACE + grants). Apply after 20261130000100.
-- ============================================================================


-- ════════════════════════════════════════════════════════════════════════════
-- 0. Pre-flight
-- ════════════════════════════════════════════════════════════════════════════
DO $$
BEGIN
  IF to_regclass('public.suppliers') IS NULL
     OR to_regclass('public.supplier_sync_runs') IS NULL
     OR to_regclass('public.supplier_alerts') IS NULL THEN
    RAISE EXCEPTION 'Apply 20261130000100_supplier_inventory_core.sql first.';
  END IF;
END $$;


-- ════════════════════════════════════════════════════════════════════════════
-- 1. Internal helpers
-- ════════════════════════════════════════════════════════════════════════════

-- One advisory-lock key per supplier. Taken by apply_supplier_snapshot and by
-- reserve_supplier_units (step 3) so a reservation and a snapshot of the same
-- supplier never interleave. Transaction-scoped (pg_advisory_xact_lock).
CREATE OR REPLACE FUNCTION public.supplier_lock_key(p_supplier_id UUID)
RETURNS BIGINT
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT hashtextextended('supplier_inventory:' || p_supplier_id::text, 0);
$$;

-- A snapshot (JSON array) as typed rows. Never raises on bad values: a value
-- that does not have the expected shape becomes NULL, and the caller counts
-- the row as invalid. Casting only after a regex check is what keeps one
-- malformed row from aborting the whole statement.
CREATE OR REPLACE FUNCTION public.supplier_snapshot_rows(p_items JSONB)
RETURNS TABLE (
  ord            BIGINT,
  external_id    TEXT,
  name           TEXT,
  brand          TEXT,
  presentation   TEXT,
  size_ml        NUMERIC,
  image_url      TEXT,
  gender         TEXT,
  release_year   INT,
  category_group TEXT,
  cost_price     NUMERIC,
  reported_qty   INT
)
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT
    e.ord,
    NULLIF(btrim(e.item->>'external_id'), ''),
    NULLIF(btrim(e.item->>'name'), ''),
    left(NULLIF(btrim(e.item->>'brand'), ''), 120),
    left(NULLIF(btrim(e.item->>'presentation'), ''), 60),
    CASE WHEN (e.item->>'size_ml') ~ '^[0-9]{1,5}(\.[0-9]{1,2})?$'
         THEN (e.item->>'size_ml')::numeric END,
    left(NULLIF(btrim(e.item->>'image_url'), ''), 500),
    left(NULLIF(btrim(e.item->>'gender'), ''), 16),
    CASE WHEN (e.item->>'release_year') ~ '^[0-9]{4}$'
         THEN (e.item->>'release_year')::int END,
    left(NULLIF(btrim(e.item->>'category_group'), ''), 32),
    CASE WHEN (e.item->>'cost_price') ~ '^[0-9]{1,10}(\.[0-9]{1,2})?$'
         THEN (e.item->>'cost_price')::numeric END,
    CASE WHEN (e.item->>'reported_qty') ~ '^[0-9]{1,7}$'
         THEN (e.item->>'reported_qty')::int END
  FROM jsonb_array_elements(
         CASE WHEN jsonb_typeof(p_items) = 'array' THEN p_items ELSE '[]'::jsonb END
       ) WITH ORDINALITY AS e(item, ord);
$$;


-- ════════════════════════════════════════════════════════════════════════════
-- 2. begin_supplier_sync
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
  IF p_trigger IS NULL OR p_trigger NOT IN ('cron', 'manual', 'dry_run') THEN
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
         last_manual_attempt_at = CASE WHEN p_trigger = 'cron' THEN last_manual_attempt_at ELSE now() END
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
-- 3. apply_supplier_snapshot
-- ════════════════════════════════════════════════════════════════════════════
-- p_items: [{ external_id, name, brand, presentation, size_ml, image_url,
--             gender, release_year, category_group, cost_price, reported_qty }]
-- p_meta:  { snapshot_sha256, parser_version, rows_found, warnings: [...] }
--
-- The app validated the snapshot already; this re-checks everything it can
-- check from the database's side (shape, uniqueness, size against the last
-- applied snapshot, mass changes) because a bug in the app must not be able to
-- wipe the catalog. Suspicious -> QUARANTINED (stored, not applied). Clean ->
-- applied in this one transaction: any error rolls ALL of it back.
CREATE OR REPLACE FUNCTION public.apply_supplier_snapshot(
  p_run_id UUID,
  p_items  JSONB,
  p_meta   JSONB DEFAULT '{}'::jsonb
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  r                  public.supplier_sync_runs%ROWTYPE;
  s                  public.suppliers%ROWTYPE;
  v_total            INT;
  v_valid            INT;
  v_invalid          INT;
  v_dupes            INT;
  v_reasons          TEXT[] := ARRAY[]::TEXT[];
  v_prev_listed      INT;
  v_prev_zero        INT;
  v_new_zero         INT;
  v_mapped_stocked   INT;
  v_mapped_zeroed    INT;
  v_added            INT := 0;
  v_changed          INT := 0;
  v_missing          INT := 0;
  v_relisted         INT := 0;
  v_mapped_affected  INT := 0;
  v_meta             JSONB := COALESCE(p_meta, '{}'::jsonb);
BEGIN
  SELECT * INTO r FROM public.supplier_sync_runs WHERE id = p_run_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'apply_supplier_snapshot: unknown run %', p_run_id;
  END IF;
  IF r.status <> 'running' THEN
    RAISE EXCEPTION 'apply_supplier_snapshot: run % is %, not running', p_run_id, r.status;
  END IF;
  IF r.trigger = 'dry_run' THEN
    RAISE EXCEPTION 'apply_supplier_snapshot: a dry run is never applied';
  END IF;

  PERFORM pg_advisory_xact_lock(public.supplier_lock_key(r.supplier_id));
  SELECT * INTO s FROM public.suppliers WHERE id = r.supplier_id FOR UPDATE;

  IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'apply_supplier_snapshot: items must be a JSON array';
  END IF;

  -- ── Shape ────────────────────────────────────────────────────────────────
  SELECT COUNT(*),
         COUNT(*) FILTER (WHERE external_id IS NOT NULL AND char_length(external_id) <= 64
                            AND name IS NOT NULL AND char_length(name) <= 300
                            AND reported_qty IS NOT NULL AND reported_qty <= s.max_reported_qty)
    INTO v_total, v_valid
    FROM public.supplier_snapshot_rows(p_items);
  v_invalid := v_total - v_valid;

  SELECT COUNT(*) - COUNT(DISTINCT external_id)
    INTO v_dupes
    FROM public.supplier_snapshot_rows(p_items)
   WHERE external_id IS NOT NULL;

  -- ── Checks against configuration and the last applied snapshot ───────────
  IF v_dupes > 0 THEN
    v_reasons := array_append(v_reasons, 'duplicate_ids');
  END IF;
  IF v_total = 0 THEN
    v_reasons := array_append(v_reasons, 'empty_catalog');
  ELSIF v_invalid * 100.0 / v_total > s.max_invalid_row_pct THEN
    v_reasons := array_append(v_reasons, 'invalid_rows');
  END IF;
  IF v_valid < s.min_catalog_rows THEN
    v_reasons := array_append(v_reasons, 'catalog_too_small');
  END IF;
  IF s.last_success_row_count IS NOT NULL AND s.last_success_row_count > 0 THEN
    IF v_valid < s.last_success_row_count * (1 - s.max_catalog_drop_pct / 100.0) THEN
      v_reasons := array_append(v_reasons, 'catalog_shrank');
    END IF;
    IF v_valid > s.last_success_row_count * (1 + s.max_catalog_growth_pct / 100.0) THEN
      v_reasons := array_append(v_reasons, 'catalog_grew');
    END IF;

    SELECT COUNT(*), COUNT(*) FILTER (WHERE reported_qty = 0)
      INTO v_prev_listed, v_prev_zero
      FROM public.supplier_products
     WHERE supplier_id = s.id AND is_listed;
    SELECT COUNT(*) FILTER (WHERE reported_qty = 0)
      INTO v_new_zero
      FROM public.supplier_snapshot_rows(p_items)
     WHERE reported_qty IS NOT NULL;
    IF v_prev_listed > 0 AND v_valid > 0
       AND (v_new_zero * 100.0 / v_valid) - (v_prev_zero * 100.0 / v_prev_listed)
           > s.max_zero_share_increase_pts THEN
      v_reasons := array_append(v_reasons, 'zero_share_jump');
    END IF;
  END IF;

  -- Mapped products that had stock and would now read 0 (or vanish). Only
  -- judged on a sample of at least 5, so two mapped products cannot trip it.
  SELECT COUNT(*),
         COUNT(*) FILTER (WHERE n.reported_qty IS NULL OR n.reported_qty = 0)
    INTO v_mapped_stocked, v_mapped_zeroed
    FROM public.supplier_products sp
    JOIN public.supplier_product_links l
      ON l.supplier_product_id = sp.id AND l.removed_at IS NULL
    LEFT JOIN LATERAL (
      SELECT x.reported_qty FROM public.supplier_snapshot_rows(p_items) x
       WHERE x.external_id = sp.external_id LIMIT 1
    ) n ON TRUE
   WHERE sp.supplier_id = s.id AND sp.is_listed AND sp.reported_qty > 0;
  IF v_mapped_stocked >= 5
     AND v_mapped_zeroed * 100.0 / v_mapped_stocked > s.max_mapped_zeroed_pct THEN
    v_reasons := array_append(v_reasons, 'mapped_mass_zero');
  END IF;

  -- ── Quarantine: keep the snapshot for review, change nothing else ─────────
  IF array_length(v_reasons, 1) IS NOT NULL THEN
    INSERT INTO public.supplier_sync_snapshots (run_id, item_count, items)
    VALUES (r.id, v_total, p_items)
    ON CONFLICT (run_id) DO NOTHING;

    UPDATE public.supplier_sync_runs
       SET status             = 'quarantined',
           finished_at        = now(),
           rows_found         = COALESCE((v_meta->>'rows_found')::int, v_total),
           rows_valid         = v_valid,
           rows_invalid       = v_invalid,
           duplicate_ids      = v_dupes,
           quarantine_reasons = to_jsonb(v_reasons),
           warnings           = COALESCE(v_meta->'warnings', '[]'::jsonb),
           snapshot_sha256    = left(v_meta->>'snapshot_sha256', 128),
           parser_version     = left(v_meta->>'parser_version', 32),
           error_code         = 'quarantined',
           duration_ms        = (EXTRACT(EPOCH FROM (now() - r.started_at)) * 1000)::int
     WHERE id = r.id;

    UPDATE public.suppliers
       SET consecutive_failures = consecutive_failures + 1,
           auth_failure_count   = 0,     -- the portal DID let us in
           last_run_status      = 'quarantined',
           last_error_code      = 'quarantined'
     WHERE id = s.id;

    RETURN jsonb_build_object('applied', false, 'status', 'quarantined',
                              'reasons', to_jsonb(v_reasons),
                              'rows_valid', v_valid, 'rows_invalid', v_invalid,
                              'duplicate_ids', v_dupes);
  END IF;

  -- ── Apply ───────────────────────────────────────────────────────────────
  -- 1. The change log, computed against the CURRENT rows (before the upsert).
  WITH snap AS (
    SELECT * FROM public.supplier_snapshot_rows(p_items)
     WHERE external_id IS NOT NULL AND name IS NOT NULL
       AND reported_qty IS NOT NULL AND reported_qty <= s.max_reported_qty
  ), cur AS (
    SELECT sp.* FROM public.supplier_products sp WHERE sp.supplier_id = s.id
  ), ins AS (
    INSERT INTO public.supplier_stock_changes
      (run_id, supplier_product_id, change_type, old_qty, new_qty, old_cost, new_cost)
    SELECT r.id, cur.id, x.change_type, cur.reported_qty, snap.reported_qty, cur.cost_price, snap.cost_price
      FROM snap
      JOIN cur ON cur.external_id = snap.external_id
      CROSS JOIN LATERAL (
        SELECT 'relisted'::text AS change_type WHERE NOT cur.is_listed
        UNION ALL
        SELECT 'quantity' WHERE cur.reported_qty IS DISTINCT FROM snap.reported_qty
        UNION ALL
        SELECT 'cost' WHERE cur.cost_price IS DISTINCT FROM snap.cost_price
      ) x
    RETURNING change_type, supplier_product_id
  )
  SELECT COUNT(DISTINCT supplier_product_id) FILTER (WHERE change_type IN ('quantity', 'cost')),
         COUNT(*) FILTER (WHERE change_type = 'relisted')
    INTO v_changed, v_relisted
    FROM ins;

  -- 2. Upsert every valid row. New products are logged as 'added' after the
  --    insert (they have no id before it).
  WITH snap AS (
    SELECT * FROM public.supplier_snapshot_rows(p_items)
     WHERE external_id IS NOT NULL AND name IS NOT NULL
       AND reported_qty IS NOT NULL AND reported_qty <= s.max_reported_qty
  ), up AS (
    INSERT INTO public.supplier_products AS sp (
      supplier_id, external_id, name, brand, presentation, size_ml, image_url,
      gender, release_year, category_group, cost_price, reported_qty,
      is_listed, first_seen_at, last_seen_at, last_seen_run_id, missing_runs, last_changed_at
    )
    SELECT s.id, snap.external_id, left(snap.name, 300), snap.brand, snap.presentation,
           snap.size_ml, snap.image_url, snap.gender, snap.release_year,
           snap.category_group, snap.cost_price, snap.reported_qty,
           TRUE, now(), now(), r.id, 0, now()
      FROM snap
    ON CONFLICT (supplier_id, external_id) DO UPDATE SET
      name             = EXCLUDED.name,
      brand            = EXCLUDED.brand,
      presentation     = EXCLUDED.presentation,
      size_ml          = EXCLUDED.size_ml,
      image_url        = EXCLUDED.image_url,
      gender           = EXCLUDED.gender,
      release_year     = EXCLUDED.release_year,
      category_group   = EXCLUDED.category_group,
      cost_price       = EXCLUDED.cost_price,
      reported_qty     = EXCLUDED.reported_qty,
      last_changed_at  = CASE
                           WHEN NOT sp.is_listed
                             OR sp.reported_qty IS DISTINCT FROM EXCLUDED.reported_qty
                             OR sp.cost_price   IS DISTINCT FROM EXCLUDED.cost_price
                           THEN now() ELSE sp.last_changed_at END,
      is_listed        = TRUE,
      last_seen_at     = now(),
      last_seen_run_id = EXCLUDED.last_seen_run_id,
      missing_runs     = 0
    RETURNING sp.id, sp.reported_qty, sp.cost_price, (xmax = 0) AS inserted
  ), added AS (
    INSERT INTO public.supplier_stock_changes (run_id, supplier_product_id, change_type, new_qty, new_cost)
    SELECT r.id, up.id, 'added', up.reported_qty, up.cost_price FROM up WHERE up.inserted
    RETURNING 1
  )
  SELECT COUNT(*) INTO v_added FROM added;

  -- 3. Products the supplier no longer lists: unlisted (not sellable), never
  --    deleted - their mappings and allocations stay auditable.
  WITH gone AS (
    UPDATE public.supplier_products sp
       SET missing_runs    = sp.missing_runs + 1,
           last_changed_at = CASE WHEN sp.is_listed THEN now() ELSE sp.last_changed_at END,
           is_listed       = FALSE
     WHERE sp.supplier_id = s.id
       AND (sp.last_seen_run_id IS DISTINCT FROM r.id)
    RETURNING sp.id, (sp.missing_runs = 1) AS newly_missing, sp.reported_qty
  ), logged AS (
    INSERT INTO public.supplier_stock_changes (run_id, supplier_product_id, change_type, old_qty)
    SELECT r.id, gone.id, 'missing', gone.reported_qty FROM gone WHERE gone.newly_missing
    RETURNING 1
  )
  SELECT COUNT(*) INTO v_missing FROM logged;

  SELECT COUNT(DISTINCT c.supplier_product_id)
    INTO v_mapped_affected
    FROM public.supplier_stock_changes c
    JOIN public.supplier_product_links l
      ON l.supplier_product_id = c.supplier_product_id AND l.removed_at IS NULL
   WHERE c.run_id = r.id;

  UPDATE public.supplier_sync_runs
     SET status            = 'succeeded',
         applied           = TRUE,
         finished_at       = now(),
         rows_found        = COALESCE((v_meta->>'rows_found')::int, v_total),
         rows_valid        = v_valid,
         rows_invalid      = v_invalid,
         duplicate_ids     = v_dupes,
         products_added    = v_added,
         products_changed  = v_changed,
         products_missing  = v_missing,
         products_relisted = v_relisted,
         mapped_affected   = v_mapped_affected,
         warnings          = COALESCE(v_meta->'warnings', '[]'::jsonb),
         snapshot_sha256   = left(v_meta->>'snapshot_sha256', 128),
         parser_version    = left(v_meta->>'parser_version', 32),
         duration_ms       = (EXTRACT(EPOCH FROM (now() - r.started_at)) * 1000)::int
   WHERE id = r.id;

  UPDATE public.suppliers
     SET last_success_at         = now(),
         last_success_fetched_at = r.started_at,
         last_success_run_id     = r.id,
         last_success_row_count  = v_valid,
         consecutive_failures    = 0,
         auth_failure_count      = 0,
         last_run_status         = 'succeeded',
         last_error_code         = NULL
   WHERE id = s.id;

  RETURN jsonb_build_object(
    'applied', true, 'status', 'succeeded',
    'rows_valid', v_valid, 'rows_invalid', v_invalid,
    'products_added', v_added, 'products_changed', v_changed,
    'products_missing', v_missing, 'products_relisted', v_relisted,
    'mapped_affected', v_mapped_affected
  );
END;
$$;


-- ════════════════════════════════════════════════════════════════════════════
-- 4. finish_supplier_sync (every outcome that is NOT an applied snapshot)
-- ════════════════════════════════════════════════════════════════════════════
-- p_status: failed | blocked | quarantined | dry_run
-- p_details: { http_status, error_code, error_message, rows_found, rows_valid,
--              rows_invalid, duplicate_ids, warnings, quarantine_reasons,
--              snapshot_sha256, parser_version, summary, auth_ok, items }
--   auth_ok = true   the portal accepted the session or the login this run
--   error_code = 'auth_failed'  counts toward the auth pause
--   status 'blocked' (403/429/challenge) pauses the sync immediately
-- Idempotent: a run that is no longer 'running' is left untouched.
CREATE OR REPLACE FUNCTION public.finish_supplier_sync(
  p_run_id  UUID,
  p_status  TEXT,
  p_details JSONB DEFAULT '{}'::jsonb
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  r        public.supplier_sync_runs%ROWTYPE;
  s        public.suppliers%ROWTYPE;
  d        JSONB := COALESCE(p_details, '{}'::jsonb);
  v_code   TEXT := left(NULLIF(d->>'error_code', ''), 64);
  v_paused TEXT;
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('failed', 'blocked', 'quarantined', 'dry_run') THEN
    RAISE EXCEPTION 'finish_supplier_sync: invalid status %', p_status;
  END IF;

  SELECT * INTO r FROM public.supplier_sync_runs WHERE id = p_run_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'finish_supplier_sync: unknown run %', p_run_id;
  END IF;
  IF r.status <> 'running' THEN
    RETURN jsonb_build_object('recorded', false, 'reason', 'not_running', 'status', r.status);
  END IF;
  IF p_status = 'dry_run' AND r.trigger <> 'dry_run' THEN
    RAISE EXCEPTION 'finish_supplier_sync: only a dry run can finish as dry_run';
  END IF;

  IF p_status = 'quarantined' AND jsonb_typeof(d->'items') = 'array' THEN
    INSERT INTO public.supplier_sync_snapshots (run_id, item_count, items)
    VALUES (r.id, jsonb_array_length(d->'items'), d->'items')
    ON CONFLICT (run_id) DO NOTHING;
  END IF;

  UPDATE public.supplier_sync_runs
     SET status             = p_status,
         finished_at        = now(),
         http_status        = CASE WHEN (d->>'http_status') ~ '^[0-9]{3}$' THEN (d->>'http_status')::int END,
         error_code         = v_code,
         error_message      = left(NULLIF(d->>'error_message', ''), 500),
         rows_found         = CASE WHEN (d->>'rows_found')    ~ '^[0-9]+$' THEN (d->>'rows_found')::int END,
         rows_valid         = CASE WHEN (d->>'rows_valid')    ~ '^[0-9]+$' THEN (d->>'rows_valid')::int END,
         rows_invalid       = CASE WHEN (d->>'rows_invalid')  ~ '^[0-9]+$' THEN (d->>'rows_invalid')::int END,
         duplicate_ids      = CASE WHEN (d->>'duplicate_ids') ~ '^[0-9]+$' THEN (d->>'duplicate_ids')::int END,
         warnings           = CASE WHEN jsonb_typeof(d->'warnings') = 'array' THEN d->'warnings' ELSE '[]'::jsonb END,
         quarantine_reasons = CASE WHEN jsonb_typeof(d->'quarantine_reasons') = 'array' THEN d->'quarantine_reasons' ELSE '[]'::jsonb END,
         snapshot_sha256    = left(d->>'snapshot_sha256', 128),
         parser_version     = left(d->>'parser_version', 32),
         summary            = CASE WHEN jsonb_typeof(d->'summary') = 'object' THEN d->'summary' ELSE '{}'::jsonb END,
         duration_ms        = (EXTRACT(EPOCH FROM (now() - r.started_at)) * 1000)::int
   WHERE id = r.id;

  SELECT * INTO s FROM public.suppliers WHERE id = r.supplier_id FOR UPDATE;

  UPDATE public.suppliers
     SET consecutive_failures = CASE WHEN p_status = 'dry_run' THEN consecutive_failures
                                     ELSE consecutive_failures + 1 END,
         last_run_status      = CASE WHEN p_status = 'dry_run' THEN last_run_status ELSE p_status END,
         last_error_code      = CASE WHEN p_status = 'dry_run' THEN last_error_code ELSE v_code END,
         auth_failure_count   = CASE
                                  WHEN (d->>'auth_ok') = 'true' THEN 0
                                  WHEN v_code = 'auth_failed' THEN auth_failure_count + 1
                                  ELSE auth_failure_count END
   WHERE id = s.id
   RETURNING * INTO s;

  -- Pauses: nothing talks to the supplier again until an admin resumes.
  IF p_status = 'blocked' THEN
    v_paused := 'blocked';
  ELSIF v_code = 'auth_failed' AND s.auth_failure_count >= s.max_auth_failures THEN
    v_paused := 'auth_failed';
  END IF;
  IF v_paused IS NOT NULL AND s.sync_paused_reason IS NULL THEN
    UPDATE public.suppliers
       SET sync_paused_reason = v_paused, sync_paused_at = now()
     WHERE id = s.id
     RETURNING * INTO s;
  END IF;

  RETURN jsonb_build_object(
    'recorded',                 true,
    'status',                   p_status,
    'consecutive_failures',     s.consecutive_failures,
    'auth_failure_count',       s.auth_failure_count,
    'paused_reason',            s.sync_paused_reason,
    'last_success_at',          s.last_success_at,
    'max_snapshot_age_minutes', s.max_snapshot_age_minutes
  );
END;
$$;


-- ════════════════════════════════════════════════════════════════════════════
-- 5. Alerts: claim (dedupe + throttle) and resolve
-- ════════════════════════════════════════════════════════════════════════════
-- TRUE means "send the email now": the alert is (re)raised and was not
-- notified within the throttle window. Flapping alerts therefore send at most
-- one email per window.
CREATE OR REPLACE FUNCTION public.claim_supplier_alert(
  p_supplier_id      UUID,
  p_alert_type       TEXT,
  p_detail           TEXT,
  p_throttle_minutes INT DEFAULT 360
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_notify BOOLEAN;
BEGIN
  INSERT INTO public.supplier_alerts AS a (supplier_id, alert_type, last_detail)
  VALUES (p_supplier_id, p_alert_type, left(p_detail, 500))
  ON CONFLICT (supplier_id, alert_type) DO UPDATE SET
    is_active       = TRUE,
    first_raised_at = CASE WHEN a.is_active THEN a.first_raised_at ELSE now() END,
    occurrences     = CASE WHEN a.is_active THEN a.occurrences + 1 ELSE 1 END,
    last_raised_at  = now(),
    resolved_at     = NULL,
    last_detail     = EXCLUDED.last_detail;

  UPDATE public.supplier_alerts
     SET last_notified_at = now()
   WHERE supplier_id = p_supplier_id
     AND alert_type  = p_alert_type
     AND (last_notified_at IS NULL
          OR last_notified_at < now() - make_interval(mins => GREATEST(COALESCE(p_throttle_minutes, 360), 1)))
  RETURNING TRUE INTO v_notify;

  RETURN COALESCE(v_notify, FALSE);
END;
$$;

-- Closes active alerts (all of them, or only p_types) and returns the types it
-- closed, so the caller can send ONE recovery email.
CREATE OR REPLACE FUNCTION public.resolve_supplier_alerts(
  p_supplier_id UUID,
  p_types       TEXT[] DEFAULT NULL
) RETURNS TEXT[]
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  WITH closed AS (
    UPDATE public.supplier_alerts
       SET is_active = FALSE, resolved_at = now()
     WHERE supplier_id = p_supplier_id
       AND is_active
       AND (p_types IS NULL OR alert_type = ANY (p_types))
    RETURNING alert_type
  )
  SELECT COALESCE(array_agg(alert_type ORDER BY alert_type), ARRAY[]::TEXT[]) FROM closed;
$$;


-- ════════════════════════════════════════════════════════════════════════════
-- 6. Grants: service_role only. Supabase's default privileges grant EXECUTE on
--    new functions to anon/authenticated directly, so REVOKE FROM PUBLIC alone
--    is NOT enough (see supabase_function_grants notes).
-- ════════════════════════════════════════════════════════════════════════════
REVOKE ALL ON FUNCTION public.supplier_lock_key(UUID)                       FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.supplier_snapshot_rows(JSONB)                 FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.begin_supplier_sync(TEXT, TEXT, UUID)         FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.apply_supplier_snapshot(UUID, JSONB, JSONB)   FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finish_supplier_sync(UUID, TEXT, JSONB)       FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_supplier_alert(UUID, TEXT, TEXT, INT)   FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.resolve_supplier_alerts(UUID, TEXT[])         FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.begin_supplier_sync(TEXT, TEXT, UUID)       TO service_role;
GRANT EXECUTE ON FUNCTION public.apply_supplier_snapshot(UUID, JSONB, JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.finish_supplier_sync(UUID, TEXT, JSONB)     TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_supplier_alert(UUID, TEXT, TEXT, INT) TO service_role;
GRANT EXECUTE ON FUNCTION public.resolve_supplier_alerts(UUID, TEXT[])       TO service_role;


-- ============================================================================
-- VERIFICATION (run after applying)
-- ============================================================================
-- 1. Nothing here is callable through the public API (all false):
--    SELECT has_function_privilege('anon',          'public.begin_supplier_sync(text,text,uuid)', 'EXECUTE'),
--           has_function_privilege('authenticated', 'public.begin_supplier_sync(text,text,uuid)', 'EXECUTE'),
--           has_function_privilege('authenticated', 'public.apply_supplier_snapshot(uuid,jsonb,jsonb)', 'EXECUTE'),
--           has_function_privilege('authenticated', 'public.finish_supplier_sync(uuid,text,jsonb)', 'EXECUTE');
--
-- 2. While Eclipse is disabled a cron run is refused (no run row is created):
--    SELECT public.begin_supplier_sync('eclipse', 'cron');   -- {"started": false, "reason": "disabled"}
--
-- 3. Behaviour: supabase/tests/20261130000100_supplier_inventory_test.sql
-- ============================================================================
