-- ============================================================================
-- 20261127000500_decant_combo_table_grants.sql
-- Decant combos: table privileges that 20261127000300 forgot.
-- ----------------------------------------------------------------------------
-- WHY
--   On TESTING, an anon read of /rest/v1/product_combo_items returned
--   42501 "permission denied for table". This project does not hand new tables
--   to the API roles by default, so every table migration here grants them
--   explicitly (levels, coupons, user_coupons, giveaways, order_account_links,
--   ...). 20261127000300 created the two combo tables with RLS policies but no
--   GRANT, so the policies could never apply: only SECURITY DEFINER functions
--   could read the rows.
--
--   Checkout and cancellation are NOT affected (they run inside definer
--   functions). What this unblocks is the phase-2 reads: the admin product page
--   listing a combo's perfumes, the admin order view and the customer's own
--   order page reading order_combo_deductions, and the e-mail builder
--   (service role).
--
-- WHAT
--   SELECT only. Writes stay impossible for API roles (0300 revoked them; the
--   only writers are admin_set_combo_items and the order functions). RLS still
--   decides which rows each role sees:
--     product_combo_items     public list (policy USING TRUE)
--     order_combo_deductions  the order's owner + admins
--
-- Idempotent. Apply after 20261127000300 (pre-flight refuses otherwise).
-- Production: apply together with 0200-0400, in order, before the phase-2 deploy.
-- ============================================================================

DO $$
BEGIN
  IF to_regclass('public.product_combo_items') IS NULL
     OR to_regclass('public.order_combo_deductions') IS NULL THEN
    RAISE EXCEPTION 'Apply 20261127000300_decant_combo_schema.sql first.';
  END IF;
END $$;

GRANT SELECT ON public.product_combo_items    TO anon, authenticated, service_role;
GRANT SELECT ON public.order_combo_deductions TO authenticated, service_role;

-- Re-assert: no API role may write either table.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.product_combo_items    FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.order_combo_deductions FROM anon, authenticated;


-- ============================================================================
-- VERIFICATION (run after applying)
-- ============================================================================
-- 1. Expected: t, t, t, f, t, t, f, f
--    SELECT has_table_privilege('anon',          'public.product_combo_items',    'SELECT') AS items_anon,
--           has_table_privilege('authenticated', 'public.product_combo_items',    'SELECT') AS items_auth,
--           has_table_privilege('service_role',  'public.product_combo_items',    'SELECT') AS items_service,
--           has_table_privilege('anon',          'public.order_combo_deductions', 'SELECT') AS deductions_anon,
--           has_table_privilege('authenticated', 'public.order_combo_deductions', 'SELECT') AS deductions_auth,
--           has_table_privilege('service_role',  'public.order_combo_deductions', 'SELECT') AS deductions_service,
--           has_table_privilege('authenticated', 'public.product_combo_items',    'INSERT') AS items_auth_insert,
--           has_table_privilege('authenticated', 'public.order_combo_deductions', 'INSERT') AS deductions_auth_insert;
--
-- 2. Then run supabase/tests/20261127000300_decant_combos_test.sql (it now
--    checks these privileges too).
-- ============================================================================
