-- ============================================================================
-- 20261130000400_supplier_admin_rpcs.sql
-- Supplier inventory integration, step 4 of 4: the admin write surface.
-- ----------------------------------------------------------------------------
-- Every admin write to the supplier tables goes through one of these SECURITY
-- DEFINER functions, each gated by is_admin() INSIDE (the app re-checks the
-- role too, but the database does not trust it):
--
--   admin_update_supplier_settings(supplier, settings)  switches, thresholds,
--                                                       caps, delivery note
--   admin_resume_supplier_sync(supplier)                clear an auth/block pause
--   admin_clear_supplier_session(supplier)              forget the portal session
--   admin_supplier_session_status(supplier)             timestamps only, never
--                                                       the cookie
--   admin_confirm_supplier_mapping(sp, variant, ...)    the ONLY way to map
--   admin_update_supplier_mapping(link, ...)            selling on/off, cap
--   admin_remove_supplier_mapping(link)                 soft delete (history kept)
--   admin_mark_supplier_allocation_fulfilled(alloc)     "bought from the supplier"
--
-- Mappings are never created from a suggestion or a name match: the admin
-- confirms a specific supplier product and a specific KROV variant, and the
-- sizes must agree (or the admin must explicitly accept an unknown supplier
-- size). Idempotent (CREATE OR REPLACE + grants). Apply after 20261130000300.
-- ============================================================================


-- ════════════════════════════════════════════════════════════════════════════
-- 0. Pre-flight
-- ════════════════════════════════════════════════════════════════════════════
DO $$
BEGIN
  IF to_regclass('public.supplier_allocations') IS NULL THEN
    RAISE EXCEPTION 'Apply 20261130000300_supplier_allocations.sql first.';
  END IF;
END $$;


-- ════════════════════════════════════════════════════════════════════════════
-- 1. Settings
-- ════════════════════════════════════════════════════════════════════════════
-- p_settings is a partial object; absent keys keep their value. Unknown keys and
-- wrong JSON types are rejected (a typo must not silently do nothing). Range
-- checks are chk_suppliers_settings, so an out-of-range value fails with 23514.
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
                                    'min_catalog_rows', 'max_reported_qty', 'max_auth_failures'];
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
-- 2. Pause / session controls
-- ════════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION public.admin_resume_supplier_sync(p_supplier_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Insufficient privilege' USING ERRCODE = '42501';
  END IF;
  UPDATE public.suppliers
     SET sync_paused_reason = NULL,
         sync_paused_at     = NULL,
         auth_failure_count = 0
   WHERE id = p_supplier_id;
  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_clear_supplier_session(p_supplier_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Insufficient privilege' USING ERRCODE = '42501';
  END IF;
  DELETE FROM public.supplier_sessions WHERE supplier_id = p_supplier_id;
  RETURN FOUND;
END;
$$;

-- Timestamps only: the encrypted cookie never leaves the service role.
CREATE OR REPLACE FUNCTION public.admin_supplier_session_status(p_supplier_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v RECORD;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Insufficient privilege' USING ERRCODE = '42501';
  END IF;
  SELECT created_at, last_used_at, expires_hint_at INTO v
    FROM public.supplier_sessions WHERE supplier_id = p_supplier_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('has_session', false);
  END IF;
  RETURN jsonb_build_object(
    'has_session',     true,
    'created_at',      v.created_at,
    'last_used_at',    v.last_used_at,
    'expires_hint_at', v.expires_hint_at
  );
END;
$$;


-- ════════════════════════════════════════════════════════════════════════════
-- 3. Mappings
-- ════════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION public.admin_confirm_supplier_mapping(
  p_supplier_product_id UUID,
  p_variant_id          UUID,
  p_max_units           INT     DEFAULT NULL,
  p_allow_unknown_size  BOOLEAN DEFAULT FALSE
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  sp        public.supplier_products%ROWTYPE;
  v         RECORD;
  v_link    public.supplier_product_links%ROWTYPE;
  v_id      UUID;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Insufficient privilege' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO sp FROM public.supplier_products WHERE id = p_supplier_product_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'mapping: supplier product does not exist';
  END IF;

  SELECT id, product_type, size_ml INTO v FROM public.product_variants WHERE id = p_variant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'mapping: KROV variant does not exist';
  END IF;
  IF v.product_type::text NOT IN ('full_size', 'set') THEN
    RAISE EXCEPTION 'mapping: only bottles and sets can be supplier-backed';
  END IF;

  -- Size must agree. An unknown supplier size is only accepted when the admin
  -- says so explicitly (e.g. a set the supplier lists without ml).
  IF sp.size_ml IS NULL THEN
    IF NOT COALESCE(p_allow_unknown_size, FALSE) THEN
      RAISE EXCEPTION 'mapping: the supplier size is unknown; confirm it explicitly';
    END IF;
  ELSIF sp.size_ml <> v.size_ml THEN
    RAISE EXCEPTION 'mapping: size mismatch (supplier % ml, KROV % ml)', sp.size_ml, v.size_ml;
  END IF;

  -- Re-confirming the same pair just updates its cap.
  SELECT * INTO v_link FROM public.supplier_product_links
   WHERE supplier_product_id = p_supplier_product_id AND removed_at IS NULL;
  IF FOUND THEN
    IF v_link.variant_id <> p_variant_id THEN
      RAISE EXCEPTION 'mapping: this supplier product is already mapped to another variant; remove that mapping first';
    END IF;
    UPDATE public.supplier_product_links
       SET max_units = p_max_units, confirmed_by = auth.uid(), confirmed_at = now()
     WHERE id = v_link.id;
    RETURN v_link.id;
  END IF;

  IF EXISTS (SELECT 1 FROM public.supplier_product_links
              WHERE variant_id = p_variant_id AND removed_at IS NULL) THEN
    RAISE EXCEPTION 'mapping: this KROV variant is already mapped to another supplier product; remove that mapping first';
  END IF;

  INSERT INTO public.supplier_product_links (supplier_id, supplier_product_id, variant_id, max_units, confirmed_by)
  VALUES (sp.supplier_id, p_supplier_product_id, p_variant_id, p_max_units, auth.uid())
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_update_supplier_mapping(
  p_link_id         UUID,
  p_selling_enabled BOOLEAN,
  p_max_units       INT     DEFAULT NULL,
  p_clear_max_units BOOLEAN DEFAULT FALSE
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Insufficient privilege' USING ERRCODE = '42501';
  END IF;
  UPDATE public.supplier_product_links
     SET selling_enabled = COALESCE(p_selling_enabled, selling_enabled),
         max_units       = CASE WHEN COALESCE(p_clear_max_units, FALSE) THEN NULL
                                ELSE COALESCE(p_max_units, max_units) END
   WHERE id = p_link_id AND removed_at IS NULL;
  RETURN FOUND;
END;
$$;

-- Soft delete: the row stays for history, and existing allocations keep their
-- link_id. Removing a mapping stops new supplier sales of that variant at once.
CREATE OR REPLACE FUNCTION public.admin_remove_supplier_mapping(p_link_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Insufficient privilege' USING ERRCODE = '42501';
  END IF;
  UPDATE public.supplier_product_links
     SET removed_at = now(), removed_by = auth.uid()
   WHERE id = p_link_id AND removed_at IS NULL;
  RETURN FOUND;
END;
$$;


-- ════════════════════════════════════════════════════════════════════════════
-- 4. Allocations: the admin bought the units from the supplier
-- ════════════════════════════════════════════════════════════════════════════
-- From here the allocation stops counting against the supplier's quantity once
-- a NEWER snapshot is fetched (the supplier's own number then reflects the
-- purchase; see supplier_variant_offer). It never adds KROV stock: the bottle
-- ships to the customer of this order.
CREATE OR REPLACE FUNCTION public.admin_mark_supplier_allocation_fulfilled(p_allocation_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_status TEXT;
  v_order  public.order_status;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Insufficient privilege' USING ERRCODE = '42501';
  END IF;

  SELECT a.status, o.order_status INTO v_status, v_order
    FROM public.supplier_allocations a
    JOIN public.orders o ON o.id = a.order_id
   WHERE a.id = p_allocation_id
     FOR UPDATE OF a;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'allocation does not exist';
  END IF;
  IF v_status NOT IN ('reserved', 'confirmed') THEN
    RAISE EXCEPTION 'allocation is %, only reserved or confirmed allocations can be fulfilled', v_status;
  END IF;
  IF v_order = 'denied' THEN
    RAISE EXCEPTION 'the order is denied; this allocation should not be fulfilled';
  END IF;

  UPDATE public.supplier_allocations
     SET status = 'fulfilled', fulfilled_at = now(), fulfilled_by = auth.uid(), updated_at = now()
   WHERE id = p_allocation_id;
  RETURN TRUE;
END;
$$;


-- ════════════════════════════════════════════════════════════════════════════
-- 5. Grants: authenticated may call (is_admin() inside decides); anon never.
-- ════════════════════════════════════════════════════════════════════════════
REVOKE ALL ON FUNCTION public.admin_update_supplier_settings(UUID, JSONB)                FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_resume_supplier_sync(UUID)                           FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_clear_supplier_session(UUID)                         FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_supplier_session_status(UUID)                        FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_confirm_supplier_mapping(UUID, UUID, INT, BOOLEAN)   FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_update_supplier_mapping(UUID, BOOLEAN, INT, BOOLEAN) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_remove_supplier_mapping(UUID)                        FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_mark_supplier_allocation_fulfilled(UUID)             FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.admin_update_supplier_settings(UUID, JSONB)                TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_resume_supplier_sync(UUID)                           TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_clear_supplier_session(UUID)                         TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_supplier_session_status(UUID)                        TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_confirm_supplier_mapping(UUID, UUID, INT, BOOLEAN)   TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_update_supplier_mapping(UUID, BOOLEAN, INT, BOOLEAN) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_remove_supplier_mapping(UUID)                        TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_mark_supplier_allocation_fulfilled(UUID)             TO authenticated;


-- ============================================================================
-- VERIFICATION (run after applying)
-- ============================================================================
-- 1. anon can call none of them (all false):
--    SELECT has_function_privilege('anon', 'public.admin_update_supplier_settings(uuid,jsonb)', 'EXECUTE'),
--           has_function_privilege('anon', 'public.admin_confirm_supplier_mapping(uuid,uuid,integer,boolean)', 'EXECUTE');
--
-- 2. A non-admin session is refused (run as a customer, or with no JWT):
--    SELECT public.admin_update_supplier_settings((SELECT id FROM public.suppliers WHERE code='eclipse'), '{}');
--    -- ERROR: Insufficient privilege
--
-- 3. Behaviour: supabase/tests/20261130000100_supplier_inventory_test.sql
-- ============================================================================
