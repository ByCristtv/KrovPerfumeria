-- ============================================================================
-- DB-LEVEL TEST SUITE -- Admin public profile
-- (migration 20261208000300_admin_customer_public_profile.sql)
-- ============================================================================
-- HOW TO RUN
--   Paste this whole file into the Supabase SQL Editor (TESTING project) and
--   run it AFTER applying the migration.
--
--   Everything happens inside BEGIN ... ROLLBACK: test users and every change
--   to them never survive the script.
--
--   PASS -> the final SELECT prints "ALL ADMIN PUBLIC PROFILE TESTS PASSED".
--   FAIL -> the script aborts with `assertion failed` naming the test, and the
--           transaction rolls back.
--
-- HOW THE CALLER IS FAKED
--   auth.uid() reads request.jwt.claims; act_as() sets it. For the GRANT / RLS
--   tests the Postgres role is switched too (SET LOCAL ROLE authenticated /
--   anon), like PostgREST does.
--
-- WHAT IS COVERED
--   A1  customers, guests and anon cannot use the function; grants are right
--   A2  admin assigns a username to a customer who has none
--   A3  admin changes an existing username
--   A4  admin makes a profile public -> both flags + leaderboard
--   A5  admin makes it private -> both flags + gone from the leaderboard
--   A6  username + visibility in one call
--   A7  duplicate (case-insensitive), malformed and reserved names refused;
--       public without a username refused; clear username + private allowed
--   A8  stale expected values -> profile_changed, nothing written
--   A9  admins and unknown ids are not targets
--   A10 unrelated columns (name, phone, avatar, role, XP) never change
--   A11 customers still manage their own username / visibility, and only theirs
--   A12 a no-op save reports changed = false
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION pg_temp.act_as(p_user UUID) RETURNS VOID
LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM set_config(
    'request.jwt.claims',
    json_build_object('sub', p_user::text, 'role', 'authenticated')::text,
    true
  );
END $f$;

CREATE OR REPLACE FUNCTION pg_temp.act_as_guest() RETURNS VOID
LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM set_config('request.jwt.claims', '', true);
END $f$;

-- Returns NULL on success, otherwise "SQLSTATE: message".
CREATE OR REPLACE FUNCTION pg_temp.try(p_sql TEXT) RETURNS TEXT
LANGUAGE plpgsql AS $f$
BEGIN
  EXECUTE p_sql;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RETURN SQLSTATE || ': ' || SQLERRM;
END $f$;

CREATE OR REPLACE FUNCTION pg_temp.make_user(p_id UUID, p_email TEXT)
RETURNS VOID
LANGUAGE plpgsql AS $f$
BEGIN
  INSERT INTO auth.users (
    id, instance_id, aud, role, email, encrypted_password,
    email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at
  ) VALUES (
    p_id, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
    p_email, 'x', now(),
    '{"provider":"email","providers":["email"]}'::jsonb,
    json_build_object('full_name', p_email)::jsonb, now(), now()
  );
END $f$;

-- Shorthand for the call under test (as whoever is currently acting).
CREATE OR REPLACE FUNCTION pg_temp.set_pp(
  p_user UUID, p_username TEXT, p_public BOOLEAN, p_exp_username TEXT, p_exp_public BOOLEAN
) RETURNS TEXT
LANGUAGE plpgsql AS $f$
BEGIN
  RETURN pg_temp.try(format(
    'SELECT public.admin_set_customer_public_profile(%L::uuid, %L, %L::boolean, %L, %L::boolean)',
    p_user, p_username, p_public, p_exp_username, p_exp_public));
END $f$;

CREATE OR REPLACE FUNCTION pg_temp.on_leaderboard(p_username TEXT) RETURNS BOOLEAN
LANGUAGE sql AS $f$
  SELECT EXISTS (SELECT 1 FROM public.get_ranking_top(50) r WHERE r.username = p_username);
$f$;

DO $$
DECLARE
  v_admin   UUID := gen_random_uuid();
  v_ana     UUID := gen_random_uuid();   -- customer, no username
  v_beto    UUID := gen_random_uuid();   -- customer, has a username
  v_carla   UUID := gen_random_uuid();   -- wholesale
  v_err     TEXT;
  v_res     JSONB;
  v_n       INT;
  v_before  public.profiles%ROWTYPE;
  v_after   public.profiles%ROWTYPE;
  v_sig     CONSTANT TEXT :=
    'public.admin_set_customer_public_profile(uuid,text,boolean,text,boolean)';
BEGIN
  -- ══ ARRANGE ═══════════════════════════════════════════════════════════════
  PERFORM pg_temp.make_user(v_admin, 'pgverify-pp-admin@krov.test');
  PERFORM pg_temp.make_user(v_ana,   'pgverify-pp-ana@krov.test');
  PERFORM pg_temp.make_user(v_beto,  'pgverify-pp-beto@krov.test');
  PERFORM pg_temp.make_user(v_carla, 'pgverify-pp-carla@krov.test');
  UPDATE public.profiles SET role = 'admin' WHERE id = v_admin;
  UPDATE public.profiles SET role = 'wholesale' WHERE id = v_carla;
  -- Enough XP to be inside get_ranking_top(50) whatever the live board holds.
  UPDATE public.profiles
     SET experience_points = 2000000000,
         phone = '+50688776655', full_name = 'Ana Pruebas'
   WHERE id = v_ana;
  UPDATE public.profiles
     SET username = 'pgv_beto', show_in_ranking = false, experience_points = 1999999999
   WHERE id = v_beto;

  -- ══ A1. Only admins ══════════════════════════════════════════════════════
  ASSERT has_function_privilege('authenticated', v_sig, 'EXECUTE'), 'A1a: authenticated may execute';
  ASSERT NOT has_function_privilege('anon', v_sig, 'EXECUTE'), 'A1b: anon may NOT execute';

  PERFORM pg_temp.act_as(v_beto);
  v_err := pg_temp.set_pp(v_ana, 'pgv_hijack', true, NULL, false);
  ASSERT v_err LIKE '%Insufficient privilege%', format('A1c: customer refused, got %s', v_err);
  v_err := pg_temp.set_pp(v_beto, 'pgv_beto2', true, 'pgv_beto', false);
  ASSERT v_err LIKE '%Insufficient privilege%', format('A1d: customer refused on own row too, got %s', v_err);

  PERFORM pg_temp.act_as(v_carla);
  v_err := pg_temp.set_pp(v_ana, 'pgv_hijack', true, NULL, false);
  ASSERT v_err LIKE '%Insufficient privilege%', format('A1e: wholesale refused, got %s', v_err);

  PERFORM pg_temp.act_as_guest();
  v_err := pg_temp.set_pp(v_ana, 'pgv_hijack', true, NULL, false);
  ASSERT v_err LIKE '%Insufficient privilege%', format('A1f: guest refused, got %s', v_err);

  SET LOCAL ROLE anon;
  v_err := pg_temp.set_pp(v_ana, 'pgv_hijack', true, NULL, false);
  ASSERT v_err LIKE '42501%', format('A1g: anon has no EXECUTE, got %s', v_err);
  RESET ROLE;

  ASSERT (SELECT username IS NULL AND NOT show_in_ranking AND NOT is_profile_public
            FROM public.profiles WHERE id = v_ana),
    'A1h: refused calls wrote nothing';

  -- ══ A2. Assign a username (stays private) ════════════════════════════════
  SELECT * INTO v_before FROM public.profiles WHERE id = v_ana;
  PERFORM pg_temp.act_as(v_admin);
  SET LOCAL ROLE authenticated;
  v_res := public.admin_set_customer_public_profile(v_ana, '  PGV_Ana  ', false, NULL, false);
  RESET ROLE;
  ASSERT v_res ->> 'username' = 'PGV_Ana' AND (v_res ->> 'changed')::boolean,
    format('A2a: trimmed username returned, got %s', v_res);
  SELECT * INTO v_after FROM public.profiles WHERE id = v_ana;
  ASSERT v_after.username = 'PGV_Ana' AND NOT v_after.show_in_ranking AND NOT v_after.is_profile_public,
    'A2b: username stored, still private';
  ASSERT NOT pg_temp.on_leaderboard('PGV_Ana'), 'A2c: private -> not on the leaderboard';

  -- ══ A10 (part 1). Unrelated columns untouched ════════════════════════════
  ASSERT v_after.full_name IS NOT DISTINCT FROM v_before.full_name
     AND v_after.phone IS NOT DISTINCT FROM v_before.phone
     AND v_after.avatar_url IS NOT DISTINCT FROM v_before.avatar_url
     AND v_after.role = v_before.role
     AND v_after.experience_points = v_before.experience_points
     AND v_after.created_at = v_before.created_at,
    'A10a: only username / visibility changed';

  -- ══ A3. Change an existing username ══════════════════════════════════════
  PERFORM pg_temp.act_as(v_admin);
  v_err := pg_temp.set_pp(v_ana, 'pgv.ana.cr', false, 'PGV_Ana', false);
  ASSERT v_err IS NULL, format('A3a: rename succeeds, got %s', v_err);
  ASSERT (SELECT username FROM public.profiles WHERE id = v_ana) = 'pgv.ana.cr', 'A3b: renamed';
  -- Case-only change of one's own name is not a duplicate of itself.
  v_err := pg_temp.set_pp(v_ana, 'PGV.Ana.CR', false, 'pgv.ana.cr', false);
  ASSERT v_err IS NULL, format('A3c: case-only rename allowed, got %s', v_err);

  -- ══ A4. Make public ══════════════════════════════════════════════════════
  v_err := pg_temp.set_pp(v_ana, 'PGV.Ana.CR', true, 'PGV.Ana.CR', false);
  ASSERT v_err IS NULL, format('A4a: publish succeeds, got %s', v_err);
  ASSERT (SELECT show_in_ranking AND is_profile_public FROM public.profiles WHERE id = v_ana),
    'A4b: both flags on';
  SET LOCAL ROLE anon;
  ASSERT pg_temp.on_leaderboard('PGV.Ana.CR'), 'A4c: on the public leaderboard (as anon)';
  RESET ROLE;

  -- ══ A5. Make private ═════════════════════════════════════════════════════
  PERFORM pg_temp.act_as(v_admin);
  v_err := pg_temp.set_pp(v_ana, 'PGV.Ana.CR', false, 'PGV.Ana.CR', true);
  ASSERT v_err IS NULL, format('A5a: unpublish succeeds, got %s', v_err);
  ASSERT (SELECT NOT show_in_ranking AND NOT is_profile_public FROM public.profiles WHERE id = v_ana),
    'A5b: both flags off';
  ASSERT NOT pg_temp.on_leaderboard('PGV.Ana.CR'), 'A5c: gone from the leaderboard';

  -- ══ A6. Both at once (wholesale target too) ══════════════════════════════
  v_err := pg_temp.set_pp(v_carla, 'pgv_carla', true, NULL, false);
  ASSERT v_err IS NULL, format('A6a: username + public in one call, got %s', v_err);
  ASSERT (SELECT username = 'pgv_carla' AND show_in_ranking AND is_profile_public
            FROM public.profiles WHERE id = v_carla),
    'A6b: both applied';

  -- ══ A7. Validation = the existing constraints ════════════════════════════
  v_err := pg_temp.set_pp(v_ana, 'PGV_BETO', false, 'PGV.Ana.CR', false);
  ASSERT v_err LIKE '23505%', format('A7a: duplicate (case-insensitive) -> 23505, got %s', v_err);
  v_err := pg_temp.set_pp(v_ana, '.bad', false, 'PGV.Ana.CR', false);
  ASSERT v_err LIKE '23514%', format('A7b: malformed -> 23514, got %s', v_err);
  v_err := pg_temp.set_pp(v_ana, 'Admin', false, 'PGV.Ana.CR', false);
  ASSERT v_err LIKE '23514%', format('A7c: reserved -> 23514, got %s', v_err);
  v_err := pg_temp.set_pp(v_ana, '', true, 'PGV.Ana.CR', false);
  ASSERT v_err LIKE '%username_required_for_public_profile%', format('A7d: public needs a name, got %s', v_err);
  ASSERT (SELECT username FROM public.profiles WHERE id = v_ana) = 'PGV.Ana.CR', 'A7e: failed calls wrote nothing';
  v_err := pg_temp.set_pp(v_carla, '   ', false, 'pgv_carla', true);
  ASSERT v_err IS NULL, format('A7f: clear name + private allowed, got %s', v_err);
  ASSERT (SELECT username IS NULL AND NOT show_in_ranking AND NOT is_profile_public
            FROM public.profiles WHERE id = v_carla),
    'A7g: cleared and private';

  -- ══ A8. Stale form ═══════════════════════════════════════════════════════
  v_err := pg_temp.set_pp(v_ana, 'pgv_new', false, 'someone_else', false);
  ASSERT v_err LIKE '%profile_changed%', format('A8a: stale username, got %s', v_err);
  v_err := pg_temp.set_pp(v_ana, 'pgv_new', false, 'PGV.Ana.CR', true);
  ASSERT v_err LIKE '%profile_changed%', format('A8b: stale visibility, got %s', v_err);
  ASSERT (SELECT username FROM public.profiles WHERE id = v_ana) = 'PGV.Ana.CR', 'A8c: nothing written';

  -- ══ A9. Not a customer ═══════════════════════════════════════════════════
  v_err := pg_temp.set_pp(v_admin, 'pgv_admin', false, NULL, false);
  ASSERT v_err LIKE '%Customer not found%', format('A9a: admin target refused, got %s', v_err);
  v_err := pg_temp.set_pp(gen_random_uuid(), 'pgv_ghost', false, NULL, false);
  ASSERT v_err LIKE '%Customer not found%', format('A9b: unknown id refused, got %s', v_err);

  -- ══ A12. No-op ═══════════════════════════════════════════════════════════
  v_res := public.admin_set_customer_public_profile(v_ana, 'PGV.Ana.CR', false, 'PGV.Ana.CR', false);
  ASSERT NOT (v_res ->> 'changed')::boolean, format('A12: no-op reports unchanged, got %s', v_res);

  -- ══ A10 (part 2). Still nothing else moved after all of the above ════════
  SELECT * INTO v_after FROM public.profiles WHERE id = v_ana;
  ASSERT v_after.full_name IS NOT DISTINCT FROM v_before.full_name
     AND v_after.phone IS NOT DISTINCT FROM v_before.phone
     AND v_after.role = v_before.role
     AND v_after.experience_points = v_before.experience_points,
    'A10b: unrelated columns unchanged after the whole run';

  -- ══ A11. Customer self-service unchanged ═════════════════════════════════
  PERFORM pg_temp.act_as(v_beto);
  SET LOCAL ROLE authenticated;
  UPDATE public.profiles SET username = 'pgv_beto_self', show_in_ranking = true WHERE id = v_beto;
  PERFORM public.set_social_profile_visibility(true);
  ASSERT (SELECT username = 'pgv_beto_self' AND show_in_ranking AND is_profile_public
            FROM public.profiles WHERE id = v_beto),
    'A11a: customer edits own username + visibility';

  UPDATE public.profiles SET username = 'pgv_stolen' WHERE id = v_ana;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  ASSERT v_n = 0, format('A11b: customer cannot touch another row, updated %s', v_n);

  v_err := NULL;
  BEGIN
    UPDATE public.profiles SET is_profile_public = false WHERE id = v_beto;
  EXCEPTION WHEN OTHERS THEN v_err := SQLSTATE; END;
  ASSERT v_err = '42501', format('A11c: is_profile_public still RPC-only, got %s', v_err);
  RESET ROLE;

  -- An admin save over the customer's own change works once the form is fresh.
  PERFORM pg_temp.act_as(v_admin);
  v_err := pg_temp.set_pp(v_beto, 'pgv_beto', false, 'pgv_beto', false);
  ASSERT v_err LIKE '%profile_changed%', format('A11d: old form refused, got %s', v_err);
  v_err := pg_temp.set_pp(v_beto, 'pgv_beto', false, 'pgv_beto_self', true);
  ASSERT v_err IS NULL, format('A11e: fresh form accepted, got %s', v_err);
END $$;

SELECT 'ALL ADMIN PUBLIC PROFILE TESTS PASSED' AS result;

ROLLBACK;
