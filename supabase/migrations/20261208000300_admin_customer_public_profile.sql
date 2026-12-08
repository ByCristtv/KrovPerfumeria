-- ============================================================================
-- 20261208000300_admin_customer_public_profile.sql
-- Admin "Clientes" panel: assign / change a customer's username and make
-- their profile public or private on their behalf.
--
-- WHY AN RPC
--   After 20261023000100 (profiles privilege hardening) an `authenticated`
--   caller can UPDATE only its OWN row ("Profiles: users update own row") and
--   only phone / avatar_url / username / show_in_ranking; is_profile_public is
--   writable only through set_social_profile_visibility(), which acts on
--   auth.uid()'s row. So an admin cannot (and must not be able to) write
--   another customer's row through the API. Same pattern as
--   admin_adjust_customer_xp(): SECURITY DEFINER, gated by is_admin() INSIDE
--   the function, so the Next server action is not the gate.
--
-- SEMANTICS — mirror the customer's own /profile switch exactly
--   The customer UI exposes ONE "public profile" switch that writes BOTH
--   show_in_ranking (leaderboard) and is_profile_public (findable in
--   /friends). This function does the same, but in ONE UPDATE, so the two
--   flags can never be left half-applied. Clearing the username while asking
--   for public is refused (the customer UI disables the switch instead).
--
-- VALIDATION — nothing new
--   The username rules are the existing constraints from 20260823000100 /
--   20260919000100, which fire on the UPDATE below exactly as they do for a
--   customer's own write:
--     profiles_username_format, profiles_username_not_reserved  -> 23514
--     profiles_ranking_requires_username                       -> 23514
--     unique index on lower(username)                          -> 23505
--   The unique index is also what makes concurrent claims safe: a second
--   transaction writing the same name blocks on the first and then fails with
--   23505 — no check-then-write race.
--
-- NO LOST UPDATES
--   The caller passes the username / visibility it SHOWED the admin. Under a
--   row lock the function compares them with the live row and raises
--   'profile_changed' if the customer edited their profile meanwhile, instead
--   of silently overwriting the customer's newer choice.
--
-- SCOPE
--   Only rows with role customer | wholesale (the /admin/clientes population).
--   Touches username, show_in_ranking, is_profile_public — nothing else
--   (updated_at is maintained by the existing trigger). XP, ranks, rewards and
--   get_ranking_top() are unchanged; the leaderboard reflects the new values on
--   its next read.
--
-- Error messages are matched by app/admin/clientes/actions.ts — change both
-- together.
--
-- Depends on: 20260823000100 (username, show_in_ranking + constraints),
--             20260919000100 (is_profile_public), is_admin().
-- Fully idempotent. Safe to re-run in Supabase Studio. No data is modified.
-- ============================================================================


CREATE OR REPLACE FUNCTION public.admin_set_customer_public_profile(
  p_user_id            UUID,
  p_username           TEXT,
  p_is_public          BOOLEAN,
  p_expected_username  TEXT,
  p_expected_is_public BOOLEAN
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  -- '' and whitespace mean "no username", like the customer form.
  v_username TEXT := NULLIF(BTRIM(p_username), '');
  v_expected TEXT := NULLIF(BTRIM(p_expected_username), '');
  v_row      RECORD;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Insufficient privilege: admin only.';
  END IF;

  IF p_user_id IS NULL OR p_is_public IS NULL OR p_expected_is_public IS NULL THEN
    RAISE EXCEPTION 'Invalid input.';
  END IF;

  -- Same name as set_social_profile_visibility()'s error, same rule.
  IF p_is_public AND v_username IS NULL THEN
    RAISE EXCEPTION 'username_required_for_public_profile';
  END IF;

  -- Row lock: serializes with the customer's own save and with another admin.
  SELECT p.username, p.show_in_ranking, p.is_profile_public, p.role::TEXT AS role
    INTO v_row
    FROM public.profiles p
   WHERE p.id = p_user_id
     FOR UPDATE;

  IF NOT FOUND OR COALESCE(v_row.role, '') NOT IN ('customer', 'wholesale') THEN
    RAISE EXCEPTION 'Customer not found.';
  END IF;

  -- Optimistic concurrency: the admin must be editing what is actually stored.
  IF v_row.username IS DISTINCT FROM v_expected
     OR v_row.show_in_ranking IS DISTINCT FROM p_expected_is_public THEN
    RAISE EXCEPTION 'profile_changed';
  END IF;

  IF v_row.username IS NOT DISTINCT FROM v_username
     AND v_row.show_in_ranking = p_is_public
     AND v_row.is_profile_public = p_is_public THEN
    RETURN jsonb_build_object(
      'user_id',           p_user_id,
      'username',          v_username,
      'show_in_ranking',   p_is_public,
      'is_profile_public', p_is_public,
      'changed',           false
    );
  END IF;

  -- One statement: the CHECKs and the unique index validate the final state.
  UPDATE public.profiles
     SET username          = v_username,
         show_in_ranking   = p_is_public,
         is_profile_public = p_is_public
   WHERE id = p_user_id;

  RETURN jsonb_build_object(
    'user_id',           p_user_id,
    'username',          v_username,
    'show_in_ranking',   p_is_public,
    'is_profile_public', p_is_public,
    'changed',           true
  );
END;
$$;

COMMENT ON FUNCTION public.admin_set_customer_public_profile(UUID, TEXT, BOOLEAN, TEXT, BOOLEAN) IS
  'Admin only: set a customer''s username and public-profile switch '
  '(show_in_ranking + is_profile_public together). Raises profile_changed if '
  'the row no longer matches the expected values.';

-- Supabase default privileges grant EXECUTE to anon/authenticated directly, so
-- REVOKE FROM PUBLIC alone is not enough. Signed-in callers only; the
-- is_admin() check inside is the gate.
REVOKE ALL ON FUNCTION public.admin_set_customer_public_profile(UUID, TEXT, BOOLEAN, TEXT, BOOLEAN)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_set_customer_public_profile(UUID, TEXT, BOOLEAN, TEXT, BOOLEAN)
  TO authenticated;


-- ============================================================================
-- VERIFICATION QUERIES — run after the migration
-- ============================================================================
-- 1. Function exists and is SECURITY DEFINER (expect prosecdef = true):
--    SELECT proname, prosecdef FROM pg_proc
--     WHERE proname = 'admin_set_customer_public_profile';
--
-- 2. Grants — authenticated yes, anon no (expect true / false):
--    SELECT has_function_privilege('authenticated',
--             'public.admin_set_customer_public_profile(uuid,text,boolean,text,boolean)', 'EXECUTE'),
--           has_function_privilege('anon',
--             'public.admin_set_customer_public_profile(uuid,text,boolean,text,boolean)', 'EXECUTE');
--
-- 3. Customer privileges unchanged (expect true, true, false):
--    SELECT has_column_privilege('authenticated', 'public.profiles', 'username', 'UPDATE'),
--           has_column_privilege('authenticated', 'public.profiles', 'show_in_ranking', 'UPDATE'),
--           has_column_privilege('authenticated', 'public.profiles', 'is_profile_public', 'UPDATE');
--
-- 4. Non-admin is refused (Studio "authenticated" role, impersonating a customer):
--    SELECT public.admin_set_customer_public_profile(
--             '<customer-uuid>'::uuid, 'aurora', true, NULL, false);
--    -- → ERROR: Insufficient privilege: admin only.
--
-- 5. No profile left in an impossible state (expect 0):
--    SELECT count(*) FROM public.profiles
--     WHERE (show_in_ranking OR is_profile_public) AND username IS NULL;
--
-- Full suite: supabase/tests/20261208000300_admin_customer_public_profile_test.sql
-- ============================================================================
