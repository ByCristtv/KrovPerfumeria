-- ============================================================================
-- 20261127000200_decant_combo_type.sql
-- Decant combos, step 1 of 3: the new variant type.
-- ----------------------------------------------------------------------------
-- A "Combo de decants" variant pours the SAME size_ml from SEVERAL perfumes'
-- decant pools (products.decant_stock_ml) instead of one. It is a separate enum
-- value on purpose -- see docs/decant-combos/README.md §2:
--   every existing `product_type = 'decant'` branch assumes "my liquid is in MY
--   product's pool". A combo reusing 'decant' would silently draw from (and, on
--   cancellation, refund into) the combo product's own empty pool. With its own
--   value, any path that does not know about combos falls into the
--   "variant.stock" branch, and chk_decant_combo_zero_stock (next migration)
--   makes that branch fail loudly instead of corrupting inventory.
--
-- ⚠ RUN THIS FILE ALONE, then continue with 20261127000300.
--   Postgres cannot use an enum value in the same transaction that added it, and
--   the next migration's CHECK constraints reference 'decant_combo'.
--
-- Safe at any time: nothing uses the value until an admin creates such a
-- variant. Idempotent.
-- ============================================================================

ALTER TYPE public.product_type ADD VALUE IF NOT EXISTS 'decant_combo';


-- ============================================================================
-- VERIFICATION
-- ============================================================================
-- 1. The value exists (expect it at the end of the list):
--    SELECT enum_range(NULL::public.product_type);
--    -> {full_size,decant,set,decant_combo}
--
-- 2. Nothing uses it yet:
--    SELECT count(*) FROM public.product_variants WHERE product_type = 'decant_combo';  -- -> 0
-- ============================================================================
