-- ============================================================================
-- 01_export_links_testing.sql  —  supplier link migration, step 1 of 2
-- ============================================================================
-- Run on: TESTING (phhrvqqlvgapbiodwpwy), in the Supabase SQL editor.
-- Read-only: one SELECT, writes nothing.
--
-- Produces ONE cell (links_json) with every ACTIVE Eclipse mapping, keyed by
-- values that mean the same in both databases:
--   * the supplier's own id (external_id)           -> finds the supplier product
--   * product slug + product_type + size_ml         -> finds the KROV variant
--     (unique per variant: uq_variant_per_product), so it does not matter if
--     the variant UUIDs differ between TESTING and production.
-- Copy the cell's value and paste it into 02_import_links_production.sql.
-- No prices, costs or credentials are included.
-- ============================================================================

SELECT count(*) AS active_links FROM public.supplier_product_links WHERE removed_at IS NULL;

SELECT jsonb_agg(
         jsonb_build_object(
           'supplier',        s.code,
           'external_id',     sp.external_id,
           'supplier_name',   sp.name,
           'product_slug',    p.slug,
           'product_type',    pv.product_type::text,
           'size_ml',         pv.size_ml,
           'sku',             pv.sku,
           'selling_enabled', l.selling_enabled,
           'max_units',       l.max_units
         )
         ORDER BY p.slug, pv.size_ml, pv.product_type::text
       )::text AS links_json
  FROM public.supplier_product_links l
  JOIN public.supplier_products sp ON sp.id = l.supplier_product_id
  JOIN public.suppliers         s  ON s.id  = l.supplier_id
  JOIN public.product_variants  pv ON pv.id = l.variant_id
  JOIN public.products          p  ON p.id  = pv.product_id
 WHERE l.removed_at IS NULL;
