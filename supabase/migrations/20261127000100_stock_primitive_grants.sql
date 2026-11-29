-- ============================================================================
-- 20261127000100_stock_primitive_grants.sql
-- SECURITY: the internal stock primitives must not be callable through the API.
-- ----------------------------------------------------------------------------
-- WHY (found 2026-11-27 while designing decant combos)
--   On TESTING, an anonymous POST to /rest/v1/rpc/decrease_variant_stock with
--   the PUBLIC anon key reached the function body ("Variant ... does not
--   exist"), i.e. anon holds EXECUTE on it. The function is SECURITY DEFINER and
--   trusts its arguments, and variant ids are public (every catalog payload
--   carries them), so anyone could:
--     * zero the stock of every bottle (the store shows "Agotado" everywhere), or
--     * pass a NEGATIVE quantity and INFLATE stock (the store oversells bottles
--       it does not have).
--   It predates the migrations folder, so no repo file ever revoked it, and
--   Supabase's default privileges grant EXECUTE on public functions to anon and
--   authenticated directly (REVOKE ... FROM PUBLIC alone is not enough).
--
-- WHO LEGITIMATELY CALLS THESE
--   decrease_variant_stock / decrease_decant_pool  -> only place_order and
--     place_admin_order (SECURITY DEFINER, owned by postgres: they execute with
--     the owner's rights, so revoking anon/authenticated does not affect them).
--   increase_decant_pool -> only restore_variant_stock (same reasoning).
--   restore_variant_stock -> the app's service-role client, and the admin RPCs /
--     sweep / webhook functions internally. It keeps its authenticated grant (it
--     refuses non-admins itself) but loses anon: its guard only rejects a
--     NON-NULL non-admin auth.uid(), and anon's auth.uid() is NULL.
--   No app code calls any of them directly (grep: only lib/checkout/
--   orderService.ts calls restore_variant_stock, through the service role).
--
-- WHAT THIS DOES
--   Grants only. No function body, table or row changes. Idempotent; safe to
--   re-run. Functions missing in a project are skipped with a NOTICE.
--
-- APPLY TO: TESTING and PRODUCTION. Independent of the combo migrations that
-- follow (20261127000200+); production does not need the combo feature to
-- benefit from it, and it can be applied before any code deploy.
-- ============================================================================

DO $$
DECLARE
  v_fn     TEXT;
  v_caller TEXT;
  v_owner  TEXT;
BEGIN
  -- Internal-only: nobody but the callers' owner may execute these.
  FOREACH v_fn IN ARRAY ARRAY[
    'public.decrease_variant_stock(uuid, integer, uuid)',
    'public.decrease_decant_pool(uuid, numeric, uuid)',
    'public.increase_decant_pool(uuid, numeric, uuid, public.stock_movement_reason)'
  ]
  LOOP
    IF to_regprocedure(v_fn) IS NULL THEN
      RAISE NOTICE 'SKIP %: function not present in this project', v_fn;
      CONTINUE;
    END IF;

    -- Insurance: the SECURITY DEFINER callers run as THEIR owner. If that owner
    -- only reached the primitive through PUBLIC, the REVOKE below would break
    -- checkout, so grant it explicitly first (a no-op when it owns the primitive).
    FOREACH v_caller IN ARRAY ARRAY[
      'public.place_order(jsonb)',
      'public.place_admin_order(jsonb)',
      'public.restore_variant_stock(uuid)'
    ]
    LOOP
      IF to_regprocedure(v_caller) IS NOT NULL THEN
        SELECT proowner::regrole::text INTO v_owner
          FROM pg_proc WHERE oid = to_regprocedure(v_caller);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %s', v_fn, v_owner);
      END IF;
    END LOOP;

    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', v_fn);
  END LOOP;

  -- restore_variant_stock: drop anon, keep authenticated (admin-gated inside)
  -- and service_role (the checkout's retire-and-replace path).
  v_fn := 'public.restore_variant_stock(uuid)';
  IF to_regprocedure(v_fn) IS NULL THEN
    RAISE NOTICE 'SKIP %: function not present in this project', v_fn;
  ELSE
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon', v_fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated, service_role', v_fn);
  END IF;
END $$;


-- ============================================================================
-- VERIFICATION (run after applying)
-- ============================================================================
-- 1. Nobody outside the owner can call the primitives -> every column false:
--    SELECT p.oid::regprocedure AS fn,
--           has_function_privilege('anon',          p.oid, 'EXECUTE') AS anon,
--           has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated
--      FROM pg_proc p
--     WHERE p.pronamespace = 'public'::regnamespace
--       AND p.proname IN ('decrease_variant_stock','decrease_decant_pool','increase_decant_pool');
--
-- 2. restore_variant_stock: anon false, authenticated true, service_role true:
--    SELECT has_function_privilege('anon',          'public.restore_variant_stock(uuid)', 'EXECUTE') AS anon,
--           has_function_privilege('authenticated', 'public.restore_variant_stock(uuid)', 'EXECUTE') AS authenticated,
--           has_function_privilege('service_role',  'public.restore_variant_stock(uuid)', 'EXECUTE') AS service_role;
--
-- 3. The callers still run with the owner's rights (SECURITY DEFINER, owner
--    postgres) -> prosecdef true, owner postgres, for both:
--    SELECT proname, prosecdef, proowner::regrole
--      FROM pg_proc
--     WHERE pronamespace = 'public'::regnamespace
--       AND proname IN ('place_order','place_admin_order','restore_variant_stock');
--
-- 4. End-to-end: place one normal test order from the storefront on TESTING
--    (or run any existing place_order suite in supabase/tests). It must still
--    succeed and decrement stock exactly as before.
-- ============================================================================
