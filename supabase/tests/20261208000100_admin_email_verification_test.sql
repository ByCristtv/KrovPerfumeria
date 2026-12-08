-- ============================================================================
-- DB-LEVEL TEST SUITE -- Verificar correo (migration 20261208000100_admin_email_verification.sql)
-- ============================================================================
-- HOW TO RUN
--   Paste this whole file into the Supabase SQL Editor (TESTING project) and
--   run it AFTER applying the migration.
--
--   Everything happens inside BEGIN ... ROLLBACK: test users, profiles, guest
--   orders and audit rows never survive the script.
--
--   PASS -> the final SELECT prints "ALL EMAIL VERIFICATION TESTS PASSED".
--   FAIL -> the script aborts with `assertion failed` naming the test, and the
--           transaction rolls back.
--
-- HOW THE CALLER IS FAKED
--   auth.uid() reads request.jwt.claims; act_as() sets it. For the GRANT / RLS
--   tests the Postgres role is switched too (SET LOCAL ROLE authenticated /
--   anon), like PostgREST does. The Admin API call itself (updateUserById) is
--   simulated by setting auth.users.email_confirmed_at as postgres, which is
--   what GoTrue does.
--
-- WHAT IS COVERED
--   E1  customers and guests can call none of the three functions
--   E2  lookup: exact + case-insensitive, '_' is not a wildcard, finds an
--       account whose profile is missing, counts unclaimed guest orders
--   E3  begin: writes a pending row (actor from auth.uid(), email lowercased);
--       wrong email / unknown id refused
--   E4  lock: a second admin cannot begin while one is pending
--   E5  finish: only the actor, only once; 'succeeded' refused while Auth
--       still says unconfirmed; invalid status refused
--   E6  after success the account cannot be confirmed again
--   E7  an abandoned lease (> 2 min) is expired and no longer blocks
--   E8  audit table: no direct writes; customers read nothing; admins read
--   E9  existing behaviour preserved: confirmation attaches guest orders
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

CREATE OR REPLACE FUNCTION pg_temp.try(p_sql TEXT) RETURNS TEXT
LANGUAGE plpgsql AS $f$
BEGIN
  EXECUTE p_sql;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RETURN SQLERRM;
END $f$;

CREATE OR REPLACE FUNCTION pg_temp.make_user(p_id UUID, p_email TEXT, p_confirmed BOOLEAN)
RETURNS VOID
LANGUAGE plpgsql AS $f$
BEGIN
  INSERT INTO auth.users (
    id, instance_id, aud, role, email, encrypted_password,
    email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at
  ) VALUES (
    p_id, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
    p_email, 'x', CASE WHEN p_confirmed THEN now() END,
    '{"provider":"email","providers":["email"]}'::jsonb,
    json_build_object('full_name', p_email)::jsonb, now(), now()
  );
END $f$;

DO $$
DECLARE
  v_admin   UUID := gen_random_uuid();
  v_admin2  UUID := gen_random_uuid();
  v_ana     UUID := gen_random_uuid();   -- unconfirmed, has a guest order
  v_beto    UUID := gen_random_uuid();   -- already confirmed
  v_carla   UUID := gen_random_uuid();   -- unconfirmed, profile missing
  v_order   UUID;
  v_log     BIGINT;
  v_log2    BIGINT;
  v_err     TEXT;
  v_n       INT;
  v_row     public.admin_auth_audit_log%ROWTYPE;
BEGIN
  -- ══ ARRANGE ═══════════════════════════════════════════════════════════════
  PERFORM pg_temp.make_user(v_admin,  'pgverify-admin@krov.test',  true);
  PERFORM pg_temp.make_user(v_admin2, 'pgverify-admin2@krov.test', true);
  PERFORM pg_temp.make_user(v_ana,    'pgverify_ana@krov.test',    false);
  PERFORM pg_temp.make_user(v_beto,   'pgverify-beto@krov.test',   true);
  PERFORM pg_temp.make_user(v_carla,  'pgverify-carla@krov.test',  false);
  UPDATE public.profiles SET role = 'admin' WHERE id IN (v_admin, v_admin2);
  DELETE FROM public.profiles WHERE id = v_carla;

  INSERT INTO public.orders (
    user_id, customer_name, customer_email, customer_phone,
    shipping_address, shipping_district, shipping_canton, shipping_province,
    shipping_cost, subtotal, discount, total, source, order_status, payment_status
  ) VALUES (
    NULL, 'PG Verify Ana', 'PGVERIFY_ANA@krov.test', '+506 8877 6655',
    '100m sur del parque', 'Cariari', 'Pococí', 'Limón',
    2900, 10000, 0, 12900, 'admin', 'pending', 'pending'
  ) RETURNING id INTO v_order;

  -- ══ E1. Customers and guests are refused ═════════════════════════════════
  PERFORM pg_temp.act_as(v_beto);
  v_err := pg_temp.try(format('SELECT * FROM public.admin_find_auth_users_by_email(%L)', 'pgverify_ana@krov.test'));
  ASSERT v_err LIKE 'Insufficient privilege%', format('E1a: find as customer, got %s', v_err);
  v_err := pg_temp.try(format('SELECT public.admin_begin_email_confirmation(%L, %L)', v_ana, 'pgverify_ana@krov.test'));
  ASSERT v_err LIKE 'Insufficient privilege%', format('E1b: begin as customer, got %s', v_err);
  v_err := pg_temp.try('SELECT public.admin_finish_email_confirmation(1, ''failed'')');
  ASSERT v_err LIKE 'Insufficient privilege%', format('E1c: finish as customer, got %s', v_err);
  PERFORM pg_temp.act_as_guest();
  v_err := pg_temp.try(format('SELECT public.admin_begin_email_confirmation(%L, %L)', v_ana, 'pgverify_ana@krov.test'));
  ASSERT v_err LIKE 'Insufficient privilege%', format('E1d: begin as guest, got %s', v_err);

  SET LOCAL ROLE anon;
  v_err := NULL;
  BEGIN
    PERFORM * FROM public.admin_find_auth_users_by_email('pgverify_ana@krov.test');
  EXCEPTION WHEN OTHERS THEN v_err := SQLSTATE; END;
  ASSERT v_err = '42501', format('E1e: anon cannot execute find, got %s', v_err);
  v_err := NULL;
  BEGIN
    PERFORM public.admin_begin_email_confirmation(v_ana, 'pgverify_ana@krov.test');
  EXCEPTION WHEN OTHERS THEN v_err := SQLSTATE; END;
  ASSERT v_err = '42501', format('E1f: anon cannot execute begin, got %s', v_err);
  v_err := NULL;
  BEGIN
    PERFORM public.admin_finish_email_confirmation(1, 'failed');
  EXCEPTION WHEN OTHERS THEN v_err := SQLSTATE; END;
  ASSERT v_err = '42501', format('E1g: anon cannot execute finish, got %s', v_err);
  RESET ROLE;

  ASSERT NOT has_function_privilege('anon', 'public.admin_find_auth_users_by_email(text)', 'EXECUTE'), 'E1h';
  ASSERT NOT has_function_privilege('anon', 'public.admin_begin_email_confirmation(uuid,text)', 'EXECUTE'), 'E1i';
  ASSERT NOT has_function_privilege('anon', 'public.admin_finish_email_confirmation(bigint,text,text)', 'EXECUTE'), 'E1j';

  -- ══ E2. Lookup ═══════════════════════════════════════════════════════════
  PERFORM pg_temp.act_as(v_admin);
  SELECT count(*) INTO v_n FROM public.admin_find_auth_users_by_email('  PGVERIFY_Ana@KROV.test ');
  ASSERT v_n = 1, format('E2a: case-insensitive exact match, got %s', v_n);
  ASSERT (SELECT user_id FROM public.admin_find_auth_users_by_email('pgverify_ana@krov.test')) = v_ana, 'E2b: right id';
  SELECT count(*) INTO v_n FROM public.admin_find_auth_users_by_email('pgverifyXana@krov.test');
  ASSERT v_n = 0, format('E2c: _ must not act as a wildcard, got %s', v_n);
  SELECT count(*) INTO v_n FROM public.admin_find_auth_users_by_email('nadie-pgverify@krov.test');
  ASSERT v_n = 0, 'E2d: unknown email -> no rows';
  ASSERT (SELECT user_id FROM public.admin_find_auth_users_by_email('pgverify-carla@krov.test')) = v_carla,
    'E2e: account without a profile is still found';
  ASSERT (SELECT unclaimed_guest_orders FROM public.admin_find_auth_users_by_email('pgverify_ana@krov.test')) = 1,
    'E2f: guest order counted (email compared case-insensitively)';
  v_err := pg_temp.try('SELECT * FROM public.admin_find_auth_users_by_email(''no-at-sign'')');
  ASSERT v_err LIKE 'Invalid email%', format('E2g: junk refused, got %s', v_err);

  -- ══ E3. Begin ════════════════════════════════════════════════════════════
  v_err := pg_temp.try(format('SELECT public.admin_begin_email_confirmation(%L, %L)', v_ana, 'otra@krov.test'));
  ASSERT v_err LIKE 'Account not found%', format('E3a: email mismatch, got %s', v_err);
  v_err := pg_temp.try(format('SELECT public.admin_begin_email_confirmation(%L, %L)', gen_random_uuid(), 'pgverify_ana@krov.test'));
  ASSERT v_err LIKE 'Account not found%', format('E3b: unknown id, got %s', v_err);
  v_err := pg_temp.try(format('SELECT public.admin_begin_email_confirmation(%L, %L)', v_beto, 'pgverify-beto@krov.test'));
  ASSERT v_err LIKE 'Email already confirmed%', format('E3c: confirmed account refused, got %s', v_err);
  ASSERT NOT EXISTS (SELECT 1 FROM public.admin_auth_audit_log WHERE target_user_id IN (v_beto)),
    'E3d: a refused begin writes nothing';

  v_log := public.admin_begin_email_confirmation(v_ana, ' PGVERIFY_ANA@krov.test ');
  SELECT * INTO v_row FROM public.admin_auth_audit_log WHERE id = v_log;
  ASSERT v_row.status = 'pending' AND v_row.completed_at IS NULL, 'E3e: pending row';
  ASSERT v_row.actor_id = v_admin, 'E3f: actor from auth.uid()';
  ASSERT v_row.target_user_id = v_ana AND v_row.target_email = 'pgverify_ana@krov.test', 'E3g: target snapshot';
  ASSERT v_row.action = 'email.confirm_manual', 'E3h: action';

  -- ══ E4. Lock ═════════════════════════════════════════════════════════════
  PERFORM pg_temp.act_as(v_admin2);
  v_err := pg_temp.try(format('SELECT public.admin_begin_email_confirmation(%L, %L)', v_ana, 'pgverify_ana@krov.test'));
  ASSERT v_err LIKE 'Confirmation already in progress%', format('E4a: second admin blocked, got %s', v_err);
  v_err := pg_temp.try(format('SELECT public.admin_begin_email_confirmation(%L, %L)', v_ana, 'pgverify_ana@krov.test'));
  ASSERT v_err LIKE 'Confirmation already in progress%', 'E4b: still blocked';

  -- ══ E5. Finish ═══════════════════════════════════════════════════════════
  v_err := pg_temp.try(format('SELECT public.admin_finish_email_confirmation(%s, ''failed'')', v_log));
  ASSERT v_err LIKE 'Audit entry not found%', format('E5a: other admin cannot close it, got %s', v_err);

  PERFORM pg_temp.act_as(v_admin);
  v_err := pg_temp.try(format('SELECT public.admin_finish_email_confirmation(%s, ''succeeded'')', v_log));
  ASSERT v_err LIKE 'Email is not confirmed%', format('E5b: fake success refused, got %s', v_err);
  v_err := pg_temp.try(format('SELECT public.admin_finish_email_confirmation(%s, ''pending'')', v_log));
  ASSERT v_err LIKE 'Invalid audit status%', format('E5c: invalid status, got %s', v_err);

  -- What updateUserById(id, { email_confirm: true }) does in GoTrue:
  UPDATE auth.users SET email_confirmed_at = now() WHERE id = v_ana;

  PERFORM public.admin_finish_email_confirmation(v_log, 'succeeded');
  SELECT * INTO v_row FROM public.admin_auth_audit_log WHERE id = v_log;
  ASSERT v_row.status = 'succeeded' AND v_row.completed_at IS NOT NULL AND v_row.error IS NULL, 'E5d: closed';
  v_err := pg_temp.try(format('SELECT public.admin_finish_email_confirmation(%s, ''failed'')', v_log));
  ASSERT v_err LIKE 'Audit entry not found%', format('E5e: closed rows are immutable, got %s', v_err);

  -- ══ E6. No second confirmation ═══════════════════════════════════════════
  PERFORM pg_temp.act_as(v_admin2);
  v_err := pg_temp.try(format('SELECT public.admin_begin_email_confirmation(%L, %L)', v_ana, 'pgverify_ana@krov.test'));
  ASSERT v_err LIKE 'Email already confirmed%', format('E6a: confirmed after the first admin, got %s', v_err);
  SELECT count(*) INTO v_n FROM public.admin_auth_audit_log WHERE target_user_id = v_ana;
  ASSERT v_n = 1, format('E6b: exactly one audit row for Ana, got %s', v_n);

  -- ══ E7. Abandoned lease ══════════════════════════════════════════════════
  PERFORM pg_temp.act_as(v_admin);
  v_log := public.admin_begin_email_confirmation(v_carla, 'pgverify-carla@krov.test');
  UPDATE public.admin_auth_audit_log SET created_at = now() - INTERVAL '3 minutes' WHERE id = v_log;

  PERFORM pg_temp.act_as(v_admin2);
  v_log2 := public.admin_begin_email_confirmation(v_carla, 'pgverify-carla@krov.test');
  ASSERT v_log2 <> v_log, 'E7a: new lease granted';
  SELECT * INTO v_row FROM public.admin_auth_audit_log WHERE id = v_log;
  ASSERT v_row.status = 'expired' AND v_row.completed_at IS NOT NULL, 'E7b: old lease marked expired';
  PERFORM public.admin_finish_email_confirmation(v_log2, 'failed', '  500 boom  ');
  SELECT * INTO v_row FROM public.admin_auth_audit_log WHERE id = v_log2;
  ASSERT v_row.status = 'failed' AND v_row.error = '500 boom', 'E7c: failure recorded, error trimmed';
  ASSERT (SELECT email_confirmed_at FROM auth.users WHERE id = v_carla) IS NULL, 'E7d: Carla untouched';

  -- ══ E8. Audit table access ═══════════════════════════════════════════════
  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.act_as(v_admin);
  v_err := NULL;
  BEGIN
    INSERT INTO public.admin_auth_audit_log (actor_id, action, target_user_id, target_email)
    VALUES (v_admin, 'email.confirm_manual', v_beto, 'pgverify-beto@krov.test');
  EXCEPTION WHEN OTHERS THEN v_err := SQLSTATE; END;
  ASSERT v_err = '42501', format('E8a: admins cannot insert directly, got %s', v_err);
  v_err := NULL;
  BEGIN
    UPDATE public.admin_auth_audit_log SET status = 'succeeded' WHERE target_user_id = v_carla;
  EXCEPTION WHEN OTHERS THEN v_err := SQLSTATE; END;
  ASSERT v_err = '42501', format('E8b: admins cannot update directly, got %s', v_err);
  SELECT count(*) INTO v_n FROM public.admin_auth_audit_log
   WHERE target_user_id IN (v_ana, v_carla);
  ASSERT v_n = 3, format('E8c: admins read the trail, got %s', v_n);

  PERFORM pg_temp.act_as(v_beto);
  SELECT count(*) INTO v_n FROM public.admin_auth_audit_log;
  ASSERT v_n = 0, format('E8d: customers read nothing, got %s', v_n);
  RESET ROLE;

  -- ══ E9. Existing confirmation side effect preserved ══════════════════════
  ASSERT (SELECT user_id FROM public.orders WHERE id = v_order) = v_ana,
    'E9: confirming Ana attached her guest order (on_auth_user_email_confirmed_claim)';
END $$;

SELECT 'ALL EMAIL VERIFICATION TESTS PASSED' AS result;

ROLLBACK;
