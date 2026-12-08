-- ============================================================================
-- DB-LEVEL TEST SUITE -- Corregir correo (migration 20261208000200_admin_email_correction.sql)
-- ============================================================================
-- HOW TO RUN
--   Paste this whole file into the Supabase SQL Editor (TESTING project) and
--   run it AFTER applying 20261208000100 and 20261208000200.
--
--   Everything happens inside BEGIN ... ROLLBACK: test users, profiles,
--   orders and audit rows never survive the script.
--
--   PASS -> the final SELECT prints "ALL EMAIL CORRECTION TESTS PASSED".
--   FAIL -> the script aborts with `assertion failed` naming the test, and the
--           transaction rolls back.
--
-- HOW GOTRUE IS SIMULATED
--   updateUserById(id, { email })     -> UPDATE auth.users SET email = new
--                                        (email_confirmed_at untouched, which
--                                        is what GoTrue does)
--   resend({ type: 'signup', email }) -> UPDATE auth.users SET
--                                        confirmation_sent_at = clock_timestamp()
--   The caller is faked with request.jwt.claims (act_as), plus SET LOCAL ROLE
--   for the GRANT tests, like PostgREST does.
--
-- WHAT IS COVERED
--   C1  customers, guests and anon can call none of the new functions; no API
--       role can call the internal helpers
--   C2  preview: taken address flagged, order counts, unchanged / unknown /
--       junk refused
--   C3  begin: refuses a confirmed account, a taken address, an unchanged
--       address; writes a pending row with both addresses and the actor
--   C4  locks: any second operation on the same account is refused (correction,
--       confirmation, resend); another account cannot claim the same new address
--   C5  finish: only the actor; 'succeeded' refused until Auth has the new
--       email; 'failed' refused once it has; 'sent' refused until a
--       confirmation was really sent; success syncs ONLY the account's own
--       orders that carried the old address
--   C6  identity preserved: same UUID, profile, XP; email still unconfirmed;
--       verifying the new address attaches guest orders placed with it
--   C7  resend: needs a real send to be 'succeeded'; confirmed accounts refused
--   C8  reconciliation of abandoned leases: correction that reached Auth ->
--       'succeeded' + orders synced; one that did not -> 'expired'
--   C9  audit table: no direct writes; constraints hold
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
    email_confirmed_at, confirmation_sent_at,
    raw_app_meta_data, raw_user_meta_data, created_at, updated_at
  ) VALUES (
    p_id, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
    p_email, 'x', CASE WHEN p_confirmed THEN now() END, now() - INTERVAL '3 days',
    '{"provider":"email","providers":["email"]}'::jsonb,
    json_build_object('full_name', p_email)::jsonb, now(), now()
  );
END $f$;

CREATE OR REPLACE FUNCTION pg_temp.make_order(p_user UUID, p_email TEXT) RETURNS UUID
LANGUAGE plpgsql AS $f$
DECLARE v_id UUID;
BEGIN
  INSERT INTO public.orders (
    user_id, customer_name, customer_email, customer_phone,
    shipping_address, shipping_district, shipping_canton, shipping_province,
    shipping_cost, subtotal, discount, total, source, order_status, payment_status
  ) VALUES (
    p_user, 'PG Correct', p_email, '+506 8877 6655',
    '100m sur del parque', 'Cariari', 'Pococí', 'Limón',
    2900, 10000, 0, 12900, 'admin', 'pending', 'pending'
  ) RETURNING id INTO v_id;
  RETURN v_id;
END $f$;

DO $$
DECLARE
  v_admin   UUID := gen_random_uuid();
  v_admin2  UUID := gen_random_uuid();
  v_ana     UUID := gen_random_uuid();   -- unconfirmed, typo address
  v_beto    UUID := gen_random_uuid();   -- confirmed
  v_carla   UUID := gen_random_uuid();   -- unconfirmed, for locks / reconcile
  v_dani    UUID := gen_random_uuid();   -- unconfirmed, for reconcile
  v_typo    TEXT := 'pgfix-ana@gmail.con';
  v_fixed   TEXT := 'pgfix-ana@gmail.com';
  v_own_old UUID;   -- Ana's order with the typo address  -> synced
  v_own_oth UUID;   -- Ana's order with another address   -> untouched
  v_g_old   UUID;   -- guest order with the typo address  -> untouched
  v_g_new   UUID;   -- guest order with the fixed address -> claimed on verify
  v_d_order UUID;
  v_log     BIGINT;
  v_log2    BIGINT;
  v_err     TEXT;
  v_n       INT;
  v_row     public.admin_auth_audit_log%ROWTYPE;
  v_prev    RECORD;
BEGIN
  -- ══ ARRANGE ═══════════════════════════════════════════════════════════════
  PERFORM pg_temp.make_user(v_admin,  'pgfix-admin@krov.test',  true);
  PERFORM pg_temp.make_user(v_admin2, 'pgfix-admin2@krov.test', true);
  PERFORM pg_temp.make_user(v_ana,    v_typo,                   false);
  PERFORM pg_temp.make_user(v_beto,   'pgfix-beto@krov.test',   true);
  PERFORM pg_temp.make_user(v_carla,  'pgfix-carla@krov.test',  false);
  PERFORM pg_temp.make_user(v_dani,   'pgfix-dani@krov.test',   false);
  UPDATE public.profiles SET role = 'admin' WHERE id IN (v_admin, v_admin2);
  UPDATE public.profiles SET experience_points = 150, phone = '88776655' WHERE id = v_ana;

  v_own_old := pg_temp.make_order(v_ana, 'PGFIX-Ana@gmail.con');
  v_own_oth := pg_temp.make_order(v_ana, 'pgfix-trabajo@krov.test');
  v_g_old   := pg_temp.make_order(NULL,  v_typo);
  v_g_new   := pg_temp.make_order(NULL,  v_fixed);
  v_d_order := pg_temp.make_order(v_dani, 'pgfix-dani@krov.test');

  -- ══ C1. Authorization ════════════════════════════════════════════════════
  PERFORM pg_temp.act_as(v_beto);
  v_err := pg_temp.try(format('SELECT * FROM public.admin_preview_email_correction(%L, %L, %L)', v_ana, v_typo, v_fixed));
  ASSERT v_err LIKE 'Insufficient privilege%', format('C1a: preview as customer, got %s', v_err);
  v_err := pg_temp.try(format('SELECT public.admin_begin_email_correction(%L, %L, %L)', v_ana, v_typo, v_fixed));
  ASSERT v_err LIKE 'Insufficient privilege%', format('C1b: begin as customer, got %s', v_err);
  v_err := pg_temp.try(format('SELECT public.admin_begin_verification_resend(%L, %L)', v_ana, v_typo));
  ASSERT v_err LIKE 'Insufficient privilege%', format('C1c: resend as customer, got %s', v_err);
  v_err := pg_temp.try('SELECT public.admin_finish_auth_operation(1, ''failed'')');
  ASSERT v_err LIKE 'Insufficient privilege%', format('C1d: finish as customer, got %s', v_err);
  v_err := pg_temp.try(format('SELECT public.admin_reconcile_auth_audit(%L)', v_ana));
  ASSERT v_err LIKE 'Insufficient privilege%', format('C1e: reconcile as customer, got %s', v_err);
  PERFORM pg_temp.act_as_guest();
  v_err := pg_temp.try(format('SELECT public.admin_begin_email_correction(%L, %L, %L)', v_ana, v_typo, v_fixed));
  ASSERT v_err LIKE 'Insufficient privilege%', format('C1f: begin as guest, got %s', v_err);

  SET LOCAL ROLE anon;
  v_err := NULL;
  BEGIN
    PERFORM public.admin_begin_email_correction(v_ana, v_typo, v_fixed);
  EXCEPTION WHEN OTHERS THEN v_err := SQLSTATE; END;
  ASSERT v_err = '42501', format('C1g: anon cannot execute begin, got %s', v_err);
  RESET ROLE;

  ASSERT NOT has_function_privilege('anon', 'public.admin_preview_email_correction(uuid,text,text)', 'EXECUTE'), 'C1h';
  ASSERT NOT has_function_privilege('anon', 'public.admin_begin_email_correction(uuid,text,text)', 'EXECUTE'), 'C1i';
  ASSERT NOT has_function_privilege('anon', 'public.admin_begin_verification_resend(uuid,text)', 'EXECUTE'), 'C1j';
  ASSERT NOT has_function_privilege('anon', 'public.admin_finish_auth_operation(bigint,text,text,text)', 'EXECUTE'), 'C1k';
  ASSERT NOT has_function_privilege('anon', 'public.admin_reconcile_auth_audit(uuid)', 'EXECUTE'), 'C1l';
  ASSERT NOT has_function_privilege('authenticated', 'public._admin_sync_order_contact_email(uuid,text,text)', 'EXECUTE'), 'C1m';
  ASSERT NOT has_function_privilege('authenticated', 'public._admin_auth_audit_reconcile(uuid)', 'EXECUTE'), 'C1n';
  ASSERT NOT has_function_privilege('anon', 'public._admin_sync_order_contact_email(uuid,text,text)', 'EXECUTE'), 'C1o';

  -- ══ C2. Preview ══════════════════════════════════════════════════════════
  PERFORM pg_temp.act_as(v_admin);
  SELECT * INTO v_prev FROM public.admin_preview_email_correction(v_ana, ' PGFIX-ANA@gmail.con ', v_fixed);
  ASSERT v_prev.email_in_use = false, 'C2a: fixed address is free';
  ASSERT v_prev.owned_orders_to_sync = 1, format('C2b: one owned order to sync, got %s', v_prev.owned_orders_to_sync);
  ASSERT v_prev.guest_orders_new_email = 1, 'C2c: one guest order under the fixed address';
  ASSERT v_prev.guest_orders_current_email = 1, 'C2d: one guest order under the typo';
  SELECT * INTO v_prev FROM public.admin_preview_email_correction(v_ana, v_typo, 'PGFIX-Beto@krov.test');
  ASSERT v_prev.email_in_use = true, 'C2e: address of another account flagged (case-insensitive)';
  v_err := pg_temp.try(format('SELECT * FROM public.admin_preview_email_correction(%L, %L, %L)', v_ana, v_typo, ' PGFIX-ana@gmail.CON'));
  ASSERT v_err LIKE 'Email unchanged%', format('C2f: same address, got %s', v_err);
  v_err := pg_temp.try(format('SELECT * FROM public.admin_preview_email_correction(%L, %L, %L)', v_ana, 'otra@krov.test', v_fixed));
  ASSERT v_err LIKE 'Account not found%', format('C2g: current email mismatch, got %s', v_err);
  v_err := pg_temp.try(format('SELECT * FROM public.admin_preview_email_correction(%L, %L, %L)', v_ana, v_typo, 'sin-arroba'));
  ASSERT v_err LIKE 'Invalid email%', format('C2h: junk refused, got %s', v_err);

  -- ══ C3. Begin ════════════════════════════════════════════════════════════
  v_err := pg_temp.try(format('SELECT public.admin_begin_email_correction(%L, %L, %L)', v_beto, 'pgfix-beto@krov.test', 'pgfix-beto2@krov.test'));
  ASSERT v_err LIKE 'Email already confirmed%', format('C3a: confirmed account refused, got %s', v_err);
  v_err := pg_temp.try(format('SELECT public.admin_begin_email_correction(%L, %L, %L)', v_ana, v_typo, 'pgfix-beto@krov.test'));
  ASSERT v_err LIKE 'Email already in use%', format('C3b: taken address refused, got %s', v_err);
  v_err := pg_temp.try(format('SELECT public.admin_begin_email_correction(%L, %L, %L)', v_ana, v_typo, v_typo));
  ASSERT v_err LIKE 'Email unchanged%', format('C3c: unchanged refused, got %s', v_err);
  v_err := pg_temp.try(format('SELECT public.admin_begin_email_correction(%L, %L, %L)', v_ana, v_typo, 'a@b'));
  ASSERT v_err LIKE 'Invalid email%', format('C3d: junk refused, got %s', v_err);
  ASSERT NOT EXISTS (SELECT 1 FROM public.admin_auth_audit_log WHERE target_user_id IN (v_ana, v_beto)),
    'C3e: refused begins write nothing';

  v_log := public.admin_begin_email_correction(v_ana, v_typo, ' PGFIX-Ana@Gmail.com ');
  SELECT * INTO v_row FROM public.admin_auth_audit_log WHERE id = v_log;
  ASSERT v_row.status = 'pending' AND v_row.completed_at IS NULL, 'C3f: pending row';
  ASSERT v_row.action = 'email.correct' AND v_row.actor_id = v_admin, 'C3g: action + actor from auth.uid()';
  ASSERT v_row.target_email = v_typo AND v_row.new_email = v_fixed, 'C3h: both addresses, lowercased';
  ASSERT v_row.prior_confirmation_sent_at IS NOT NULL, 'C3i: prior send time captured';

  -- ══ C4. Locks ════════════════════════════════════════════════════════════
  PERFORM pg_temp.act_as(v_admin2);
  v_err := pg_temp.try(format('SELECT public.admin_begin_email_correction(%L, %L, %L)', v_ana, v_typo, 'pgfix-ana2@gmail.com'));
  ASSERT v_err LIKE 'Operation already in progress%', format('C4a: second correction blocked, got %s', v_err);
  v_err := pg_temp.try(format('SELECT public.admin_begin_email_confirmation(%L, %L)', v_ana, v_typo));
  ASSERT v_err LIKE 'Confirmation already in progress%', format('C4b: confirmation blocked too, got %s', v_err);
  v_err := pg_temp.try(format('SELECT public.admin_begin_verification_resend(%L, %L)', v_ana, v_typo));
  ASSERT v_err LIKE 'Operation already in progress%', format('C4c: resend blocked too, got %s', v_err);
  v_err := pg_temp.try(format('SELECT public.admin_begin_email_correction(%L, %L, %L)', v_carla, 'pgfix-carla@krov.test', v_fixed));
  ASSERT v_err LIKE 'Email already in use%', format('C4d: another account cannot take the same new address, got %s', v_err);

  -- ══ C5. Finish ═══════════════════════════════════════════════════════════
  v_err := pg_temp.try(format('SELECT public.admin_finish_auth_operation(%s, ''failed'')', v_log));
  ASSERT v_err LIKE 'Audit entry not found%', format('C5a: other admin cannot close it, got %s', v_err);

  PERFORM pg_temp.act_as(v_admin);
  v_err := pg_temp.try(format('SELECT public.admin_finish_auth_operation(%s, ''succeeded'')', v_log));
  ASSERT v_err LIKE 'Email was not changed%', format('C5b: fake success refused, got %s', v_err);
  v_err := pg_temp.try(format('SELECT public.admin_finish_auth_operation(%s, ''already_confirmed'')', v_log));
  ASSERT v_err LIKE 'Invalid audit status%', format('C5c: invalid status for a correction, got %s', v_err);

  -- updateUserById(id, { email: fixed }):
  UPDATE auth.users SET email = v_fixed WHERE id = v_ana;

  v_err := pg_temp.try(format('SELECT public.admin_finish_auth_operation(%s, ''failed'', ''x'')', v_log));
  ASSERT v_err LIKE 'Email was changed%', format('C5d: cannot record failure once Auth changed, got %s', v_err);
  v_err := pg_temp.try(format('SELECT public.admin_finish_auth_operation(%s, ''succeeded'', NULL, ''sent'')', v_log));
  ASSERT v_err LIKE 'Verification email not sent%', format('C5e: "sent" refused without a send, got %s', v_err);

  -- resend({ type: 'signup', email: fixed }):
  UPDATE auth.users SET confirmation_sent_at = clock_timestamp() WHERE id = v_ana;

  v_n := public.admin_finish_auth_operation(v_log, 'succeeded', NULL, 'sent');
  ASSERT v_n = 1, format('C5f: one order synced, got %s', v_n);
  SELECT * INTO v_row FROM public.admin_auth_audit_log WHERE id = v_log;
  ASSERT v_row.status = 'succeeded' AND v_row.verification_email = 'sent'
         AND v_row.orders_synced = 1 AND v_row.completed_at IS NOT NULL, 'C5g: row closed with outcome';
  ASSERT (SELECT customer_email FROM public.orders WHERE id = v_own_old) = v_fixed, 'C5h: own typo order synced';
  ASSERT (SELECT customer_email FROM public.orders WHERE id = v_own_oth) = 'pgfix-trabajo@krov.test',
    'C5i: own order with another contact email untouched';
  ASSERT (SELECT customer_email FROM public.orders WHERE id = v_g_old) = v_typo
         AND (SELECT user_id FROM public.orders WHERE id = v_g_old) IS NULL,
    'C5j: guest order with the typo untouched and unowned';
  v_err := pg_temp.try(format('SELECT public.admin_finish_auth_operation(%s, ''succeeded'')', v_log));
  ASSERT v_err LIKE 'Audit entry not found%', format('C5k: closed rows are immutable, got %s', v_err);

  -- ══ C6. Identity preserved ═══════════════════════════════════════════════
  ASSERT (SELECT count(*) FROM auth.users WHERE lower(email) IN (v_typo, v_fixed)) = 1, 'C6a: no second account';
  ASSERT (SELECT id FROM auth.users WHERE email = v_fixed) = v_ana, 'C6b: same UUID';
  ASSERT (SELECT email_confirmed_at FROM auth.users WHERE id = v_ana) IS NULL, 'C6c: still unverified';
  ASSERT (SELECT experience_points FROM public.profiles WHERE id = v_ana) = 150
         AND (SELECT phone FROM public.profiles WHERE id = v_ana) = '88776655', 'C6d: profile intact';
  ASSERT (SELECT count(*) FROM public.orders WHERE user_id = v_ana) = 2, 'C6e: owned orders still owned';
  ASSERT (SELECT user_id FROM public.orders WHERE id = v_g_new) IS NULL, 'C6f: nothing claimed before verifying';

  -- The customer opens the link (GoTrue sets email_confirmed_at):
  UPDATE auth.users SET email_confirmed_at = now() WHERE id = v_ana;
  ASSERT (SELECT user_id FROM public.orders WHERE id = v_g_new) = v_ana,
    'C6g: verifying the corrected address claims guest orders placed with it';
  ASSERT (SELECT user_id FROM public.orders WHERE id = v_g_old) IS NULL,
    'C6h: guest orders under the typo are still not claimed';

  -- ══ C7. Resend ═══════════════════════════════════════════════════════════
  v_err := pg_temp.try(format('SELECT public.admin_begin_verification_resend(%L, %L)', v_ana, v_fixed));
  ASSERT v_err LIKE 'Email already confirmed%', format('C7a: confirmed account refused, got %s', v_err);

  v_log := public.admin_begin_verification_resend(v_carla, 'PGFIX-Carla@krov.test');
  v_err := pg_temp.try(format('SELECT public.admin_finish_auth_operation(%s, ''succeeded'')', v_log));
  ASSERT v_err LIKE 'Verification email not sent%', format('C7b: fake send refused, got %s', v_err);
  v_err := pg_temp.try(format('SELECT public.admin_finish_auth_operation(%s, ''already_confirmed'')', v_log));
  ASSERT v_err LIKE 'Email is not confirmed%', format('C7c: fake already_confirmed refused, got %s', v_err);
  UPDATE auth.users SET confirmation_sent_at = clock_timestamp() WHERE id = v_carla;
  v_n := public.admin_finish_auth_operation(v_log, 'succeeded');
  SELECT * INTO v_row FROM public.admin_auth_audit_log WHERE id = v_log;
  ASSERT v_n = 0 AND v_row.status = 'succeeded' AND v_row.verification_email = 'sent'
         AND v_row.new_email IS NULL AND v_row.orders_synced IS NULL, 'C7d: resend recorded';

  v_log := public.admin_begin_verification_resend(v_carla, 'pgfix-carla@krov.test');
  PERFORM public.admin_finish_auth_operation(v_log, 'failed', '429 over_email_send_rate_limit');
  SELECT * INTO v_row FROM public.admin_auth_audit_log WHERE id = v_log;
  ASSERT v_row.status = 'failed' AND v_row.verification_email = 'failed'
         AND v_row.error = '429 over_email_send_rate_limit', 'C7e: failed send recorded';

  -- ══ C8. Reconciliation ═══════════════════════════════════════════════════
  -- (a) Dani: the Admin API call landed, the server died before finishing.
  v_log := public.admin_begin_email_correction(v_dani, 'pgfix-dani@krov.test', 'pgfix-daniela@krov.test');
  UPDATE auth.users SET email = 'pgfix-daniela@krov.test' WHERE id = v_dani;
  UPDATE public.admin_auth_audit_log SET created_at = now() - INTERVAL '3 minutes' WHERE id = v_log;
  -- (b) Carla: the server died BEFORE the Admin API call.
  v_log2 := public.admin_begin_email_correction(v_carla, 'pgfix-carla@krov.test', 'pgfix-carlita@krov.test');
  UPDATE public.admin_auth_audit_log SET created_at = now() - INTERVAL '3 minutes' WHERE id = v_log2;

  -- A fresh lease (< 2 min) is never touched:
  ASSERT public.admin_reconcile_auth_audit(gen_random_uuid()) = 0, 'C8a: nothing to reconcile';

  PERFORM pg_temp.act_as(v_admin2);
  v_n := public.admin_reconcile_auth_audit(v_dani);
  ASSERT v_n = 1, format('C8b: one lease reconciled, got %s', v_n);
  SELECT * INTO v_row FROM public.admin_auth_audit_log WHERE id = v_log;
  ASSERT v_row.status = 'succeeded' AND v_row.orders_synced = 1 AND v_row.error LIKE 'Reconciled%',
    'C8c: correction that reached Auth completed';
  ASSERT (SELECT customer_email FROM public.orders WHERE id = v_d_order) = 'pgfix-daniela@krov.test',
    'C8d: and its orders synced';

  -- Beginning anything on Carla reconciles her abandoned lease first:
  v_log := public.admin_begin_verification_resend(v_carla, 'pgfix-carla@krov.test');
  SELECT * INTO v_row FROM public.admin_auth_audit_log WHERE id = v_log2;
  ASSERT v_row.status = 'expired' AND v_row.completed_at IS NOT NULL, 'C8e: unreached correction expired';
  ASSERT (SELECT email FROM auth.users WHERE id = v_carla) = 'pgfix-carla@krov.test', 'C8f: Carla untouched';
  PERFORM public.admin_finish_auth_operation(v_log, 'failed', 'test');

  -- ══ C9. Audit table ══════════════════════════════════════════════════════
  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.act_as(v_admin);
  v_err := NULL;
  BEGIN
    INSERT INTO public.admin_auth_audit_log (actor_id, action, target_user_id, target_email, new_email)
    VALUES (v_admin, 'email.correct', v_beto, 'pgfix-beto@krov.test', 'x@krov.test');
  EXCEPTION WHEN OTHERS THEN v_err := SQLSTATE; END;
  ASSERT v_err = '42501', format('C9a: admins cannot insert directly, got %s', v_err);
  SELECT count(*) INTO v_n FROM public.admin_auth_audit_log WHERE target_user_id IN (v_ana, v_carla, v_dani);
  ASSERT v_n = 6, format('C9b: admins read the trail, got %s', v_n);
  PERFORM pg_temp.act_as(v_beto);
  SELECT count(*) INTO v_n FROM public.admin_auth_audit_log;
  ASSERT v_n = 0, format('C9c: customers read nothing, got %s', v_n);
  RESET ROLE;

  v_err := NULL;
  BEGIN
    INSERT INTO public.admin_auth_audit_log (actor_id, action, target_user_id, target_email)
    VALUES (v_admin, 'email.correct', v_beto, 'pgfix-beto@krov.test');
  EXCEPTION WHEN OTHERS THEN v_err := SQLSTATE; END;
  ASSERT v_err = '23514', format('C9d: a correction needs new_email, got %s', v_err);
  v_err := NULL;
  BEGIN
    INSERT INTO public.admin_auth_audit_log (actor_id, action, target_user_id, target_email)
    VALUES (v_admin, 'email.delete_everything', v_beto, 'pgfix-beto@krov.test');
  EXCEPTION WHEN OTHERS THEN v_err := SQLSTATE; END;
  ASSERT v_err = '23514', format('C9e: unknown action refused, got %s', v_err);
END $$;

SELECT 'ALL EMAIL CORRECTION TESTS PASSED' AS result;

ROLLBACK;
