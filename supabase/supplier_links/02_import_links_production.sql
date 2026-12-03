-- ============================================================================
-- 02_import_links_production.sql  —  supplier link migration, step 2 of 2
-- ============================================================================
-- Run on: PRODUCTION, in the Supabase SQL editor, AFTER:
--   * migrations 20261130000100 … 20261201000100 are applied, and
--   * production has done at least one real sync (Sincronizar ahora) so its
--     supplier_products exist. Shadow mode / selling switches can stay OFF.
--
-- HOW:
--   1. Paste the links_json cell from 01_export_links_testing.sql between the
--      $links$ markers below (replace the []).
--   2. Run it as is: c_mode = 'DRY_RUN'. It writes NOTHING (it rolls back on
--      purpose) and the error text is the report: how many links would be
--      created and which ones cannot be matched, and why.
--   3. Change c_mode to 'APPLY' and run again to create them.
--
-- WHAT IT DOES: for each exported link it finds the supplier product by
-- (supplier, external_id) and the variant by (product slug, type, size), and
-- inserts an active link — the same rules as admin_confirm_supplier_mapping
-- (size must agree; the table's own guard trigger enforces bottle/set only).
-- It never changes or removes an existing link, never touches switches,
-- stock, prices or orders. Re-running is safe: pairs already linked are
-- reported as "already".
-- Links are created with confirmed_by = NULL (the SQL editor has no admin
-- session); selling_enabled / max_units are copied from TESTING.
-- ============================================================================

DO $import$
DECLARE
  -- ▼▼▼ 'DRY_RUN' first. Change to 'APPLY' only after the report looks right. ▼▼▼
  c_mode  CONSTANT text  := 'DRY_RUN';
  c_links CONSTANT jsonb := $links$[]$links$::jsonb;

  r          jsonb;
  v_sup      uuid;
  sp         public.supplier_products%ROWTYPE;
  v          RECORD;
  v_other    uuid;
  n_total    int := 0;
  n_insert   int := 0;
  n_already  int := 0;
  n_skip     int := 0;
  n_problems int := 0;
  v_problems text := '';

  v_note text;
BEGIN
  IF c_mode NOT IN ('DRY_RUN', 'APPLY') THEN
    RAISE EXCEPTION 'c_mode must be DRY_RUN or APPLY (got %).', c_mode;
  END IF;
  IF jsonb_typeof(c_links) <> 'array' OR jsonb_array_length(c_links) = 0 THEN
    RAISE EXCEPTION 'Paste the links_json cell from step 1 between the $links$ markers first.';
  END IF;

  FOR r IN SELECT * FROM jsonb_array_elements(c_links)
  LOOP
    n_total := n_total + 1;
    v_note := NULL;

    SELECT id INTO v_sup FROM public.suppliers WHERE code = r->>'supplier';
    IF v_sup IS NULL THEN
      v_note := 'supplier not found';
    END IF;

    IF v_note IS NULL THEN
      SELECT * INTO sp FROM public.supplier_products
       WHERE supplier_id = v_sup AND external_id = r->>'external_id';
      IF NOT FOUND THEN
        v_note := 'supplier product not in production (not synced / no longer listed)';
      END IF;
    END IF;

    IF v_note IS NULL THEN
      SELECT pv.id, pv.size_ml, pv.product_type::text AS product_type INTO v
        FROM public.product_variants pv
        JOIN public.products p ON p.id = pv.product_id
       WHERE p.slug = r->>'product_slug'
         AND pv.product_type::text = r->>'product_type'
         AND pv.size_ml IS NOT DISTINCT FROM NULLIF(r->>'size_ml', '')::numeric;
      IF NOT FOUND THEN
        v_note := 'KROV variant not found in production';
      ELSIF sp.size_ml IS NOT NULL AND sp.size_ml <> v.size_ml THEN
        v_note := format('size mismatch (supplier %s ml, KROV %s ml)', sp.size_ml, v.size_ml);
      END IF;
    END IF;

    IF v_note IS NULL THEN
      SELECT variant_id INTO v_other FROM public.supplier_product_links
       WHERE supplier_product_id = sp.id AND removed_at IS NULL;
      IF FOUND THEN
        IF v_other = v.id THEN
          n_already := n_already + 1;
          CONTINUE;
        END IF;
        v_note := 'supplier product is already linked to a different variant';
      ELSIF EXISTS (SELECT 1 FROM public.supplier_product_links
                     WHERE variant_id = v.id AND removed_at IS NULL) THEN
        v_note := 'variant is already linked to a different supplier product';
      END IF;
    END IF;

    IF v_note IS NOT NULL THEN
      n_skip := n_skip + 1;
      n_problems := n_problems + 1;
      IF n_problems <= 60 THEN
        v_problems := v_problems || format(E'\n  - %s · %s · %s ml · supplier id %s (%s): %s',
          r->>'product_slug', r->>'product_type', r->>'size_ml', r->>'external_id',
          left(COALESCE(r->>'supplier_name', ''), 40), v_note);
      END IF;
      CONTINUE;
    END IF;

    INSERT INTO public.supplier_product_links
      (supplier_id, supplier_product_id, variant_id, selling_enabled, max_units)
    VALUES
      (v_sup, sp.id, v.id,
       COALESCE((r->>'selling_enabled')::boolean, true),
       NULLIF(r->>'max_units', '')::int);
    n_insert := n_insert + 1;
  END LOOP;

  IF c_mode = 'DRY_RUN' THEN
    RAISE EXCEPTION E'DRY RUN, nothing written. Exported %: would create %, already linked %, cannot match %.%\nChange c_mode to APPLY to create them.',
      n_total, n_insert, n_already, n_skip,
      CASE WHEN n_problems > 0 THEN E'\nCannot match' || CASE WHEN n_problems > 60 THEN ' (first 60)' ELSE '' END || E':' || v_problems ELSE '' END;
  END IF;
END
$import$;

-- After APPLY, check the result:
-- SELECT s.code, count(*) AS active_links
--   FROM public.supplier_product_links l JOIN public.suppliers s ON s.id = l.supplier_id
--  WHERE l.removed_at IS NULL GROUP BY s.code;
