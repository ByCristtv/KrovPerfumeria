-- ============================================================================
-- 20261208000200_admin_email_correction.sql
-- Admin → Clientes → Verificar correo, second capability: CORRECT the email of
-- an account registered with a typo (cliente@gmail.con → cliente@gmail.com)
-- without creating a new account. Depends on 20261208000100 (apply it first).
--
-- HOW A CORRECTION WORKS (the change itself is NOT done in SQL)
--   The Next server calls Supabase's Admin API with the service-role key:
--     1. auth.admin.updateUserById(id, { email })   — same UUID, new address.
--        `email_confirm` is deliberately NOT sent: GoTrue keeps the account's
--        current confirmation state on an admin email change (it never clears
--        email_confirmed_at), so corrections are only allowed on accounts whose
--        email is NOT confirmed — the new address then stays unverified. The
--        same call clears pending tokens, so an old link mailed to the wrong
--        address stops working.
--     2. auth.resend({ type: 'signup', email: new }) — the standard "confirm
--        your email" message, to the corrected address. GoTrue answers 200 even
--        when it sends nothing, so success is judged by
--        auth.users.confirmation_sent_at moving forward, not by the response.
--   Every row in auth.users' dependants (profiles, orders, XP, coupons,
--   addresses, friends…) hangs off the UUID, which never changes.
--
-- WHAT THIS MIGRATION ADDS
--   1. admin_auth_audit_log gains the correction fields:
--        new_email                  — the corrected address (target_email keeps
--                                     the original);
--        verification_email         — 'sent' | 'failed' for the follow-up mail;
--        orders_synced              — order contact emails rewritten;
--        prior_confirmation_sent_at — Auth's value when the row was opened, so
--                                     "the email was sent" can be PROVEN by
--                                     the database instead of claimed.
--      New actions: 'email.correct', 'email.resend_verification'.
--   2. The per-account lock now spans ALL actions (one pending operation per
--      account, whatever it is) — a confirmation and a correction of the same
--      account can no longer interleave. A second partial UNIQUE index stops
--      two admins from moving two accounts onto the same address at once.
--   3. admin_preview_email_correction  — read-only: is the new address taken,
--      how many order contact emails would be synced, how many guest orders
--      exist under each address. Feeds the comparison the admin confirms.
--   4. admin_begin_email_correction    — audit row + lock BEFORE the Admin API
--      call; refuses confirmed accounts, unchanged addresses, taken addresses.
--   5. admin_begin_verification_resend — same, for "Reenviar verificación"
--      (the recovery path when the mail fails after a correction).
--   6. admin_finish_auth_operation     — closes either of the two. 'succeeded'
--      for a correction is refused unless auth.users really has the new email,
--      and only then syncs order contact emails (same transaction as the audit
--      update). 'sent' is refused unless confirmation_sent_at moved.
--   7. admin_reconcile_auth_audit      — heals an operation whose server died
--      after the Admin API call (see "Partial failures").
--   8. admin_begin_email_confirmation (20261208000100) is replaced: same
--      behaviour, but it now uses the shared lock + reconciliation.
--
-- EMAIL COPIES OUTSIDE SUPABASE AUTH (audited 2026-12-08)
--   public.profiles has NO email column. The only copy is
--   public.orders.customer_email, the contact address typed per order (also
--   used by order emails). It is synced NARROWLY: only orders that BELONG to
--   the account (user_id = target) AND carry the old address. Untouched:
--     * guest orders (user_id IS NULL) with the old address — they are not
--       the account's; "Ligar pedidos" links them if needed;
--     * owned orders with a different contact email — the customer chose it.
--   No trigger on orders fires on customer_email (XP, coupons, supplier
--   allocations all watch order_status / payment_status; user_id resolution
--   is BEFORE INSERT only). Everything else reads auth.users.email live.
--   When the customer verifies the corrected address, the existing
--   on_auth_user_email_confirmed_claim trigger attaches guest orders placed
--   with the CORRECTED address — correct, since they proved owning it.
--
-- PARTIAL FAILURES
--   Auth is changed before the audit row is closed. If the row cannot be
--   closed (server died, DB unreachable), it stays 'pending'; after 2 minutes
--   _admin_auth_audit_reconcile marks it 'succeeded' (and syncs the orders) if
--   Auth has the new address, or 'expired' otherwise. It runs on every begin
--   and when the admin looks the account up, so nothing stays half-done
--   silently.
--
-- Error messages are matched by app/admin/clientes/verificar-correo/_lib/
-- accountAdmin.ts — change both together.
--
-- Fully idempotent. Safe to re-run in Supabase Studio.
-- ============================================================================


-- ────────────────────────────────────────────────────────────────────────────
-- 1. Audit table: correction fields + new actions
-- ────────────────────────────────────────────────────────────────────────────
ALTER TABLE public.admin_auth_audit_log
  ADD COLUMN IF NOT EXISTS new_email                  TEXT,
  ADD COLUMN IF NOT EXISTS verification_email         TEXT,
  ADD COLUMN IF NOT EXISTS orders_synced              INTEGER,
  ADD COLUMN IF NOT EXISTS prior_confirmation_sent_at TIMESTAMPTZ;

-- The column-level CHECK from 20261208000100 got Postgres' default name.
ALTER TABLE public.admin_auth_audit_log
  DROP CONSTRAINT IF EXISTS admin_auth_audit_log_action_check;
ALTER TABLE public.admin_auth_audit_log
  ADD CONSTRAINT admin_auth_audit_log_action_check
  CHECK (action IN ('email.confirm_manual', 'email.correct', 'email.resend_verification'));

ALTER TABLE public.admin_auth_audit_log
  DROP CONSTRAINT IF EXISTS admin_auth_audit_log_new_email;
ALTER TABLE public.admin_auth_audit_log
  ADD CONSTRAINT admin_auth_audit_log_new_email
  CHECK (
    (action = 'email.correct') = (new_email IS NOT NULL)
    AND (new_email IS NULL
         OR (char_length(new_email) BETWEEN 3 AND 320 AND new_email <> target_email))
  );

ALTER TABLE public.admin_auth_audit_log
  DROP CONSTRAINT IF EXISTS admin_auth_audit_log_verification_email;
ALTER TABLE public.admin_auth_audit_log
  ADD CONSTRAINT admin_auth_audit_log_verification_email
  CHECK (verification_email IS NULL OR verification_email IN ('sent', 'failed'));

ALTER TABLE public.admin_auth_audit_log
  DROP CONSTRAINT IF EXISTS admin_auth_audit_log_orders_synced;
ALTER TABLE public.admin_auth_audit_log
  ADD CONSTRAINT admin_auth_audit_log_orders_synced
  CHECK (orders_synced IS NULL OR orders_synced >= 0);


-- ────────────────────────────────────────────────────────────────────────────
-- 2. Locks
-- ────────────────────────────────────────────────────────────────────────────
-- One in-flight operation per ACCOUNT, whatever the action (was per action).
DROP INDEX IF EXISTS public.uq_admin_auth_audit_log_one_pending;
CREATE UNIQUE INDEX IF NOT EXISTS uq_admin_auth_audit_log_pending_per_user
  ON public.admin_auth_audit_log (target_user_id)
  WHERE status = 'pending';

-- Two accounts cannot be moved onto the same address at the same time
-- (the "is it taken?" check alone would let both pass).
CREATE UNIQUE INDEX IF NOT EXISTS uq_admin_auth_audit_log_pending_new_email
  ON public.admin_auth_audit_log (new_email)
  WHERE status = 'pending' AND action = 'email.correct';


-- ────────────────────────────────────────────────────────────────────────────
-- 3. Internal helpers (no API role can execute them)
-- ────────────────────────────────────────────────────────────────────────────

-- Rewrites the contact email on the account's OWN orders that still carry the
-- old address. Returns the number of orders changed.
CREATE OR REPLACE FUNCTION public._admin_sync_order_contact_email(
  p_user_id   UUID,
  p_old_email TEXT,
  p_new_email TEXT
) RETURNS INTEGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_n INTEGER;
BEGIN
  UPDATE public.orders
     SET customer_email = p_new_email
   WHERE user_id = p_user_id
     AND customer_email IS NOT NULL
     AND lower(btrim(customer_email)) = lower(btrim(p_old_email));
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$$;

REVOKE ALL ON FUNCTION public._admin_sync_order_contact_email(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;


-- Closes this account's abandoned leases (> 2 minutes). A correction whose
-- change DID reach Supabase Auth is completed (orders synced, 'succeeded');
-- anything else becomes 'expired' (outcome unknown). Returns rows closed.
CREATE OR REPLACE FUNCTION public._admin_auth_audit_reconcile(p_user_id UUID)
RETURNS INTEGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  r      RECORD;
  v_n    INTEGER := 0;
  v_sync INTEGER;
BEGIN
  FOR r IN
    SELECT l.id, l.action, l.target_email, l.new_email
      FROM public.admin_auth_audit_log l
     WHERE l.target_user_id = p_user_id
       AND l.status = 'pending'
       AND l.created_at < now() - INTERVAL '2 minutes'
       FOR UPDATE
  LOOP
    IF r.action = 'email.correct' AND EXISTS (
      SELECT 1 FROM auth.users u
       WHERE u.id = p_user_id AND lower(u.email) = r.new_email
    ) THEN
      v_sync := public._admin_sync_order_contact_email(p_user_id, r.target_email, r.new_email);
      UPDATE public.admin_auth_audit_log
         SET status        = 'succeeded',
             orders_synced = v_sync,
             completed_at  = now(),
             error         = 'Reconciled after the lease expired: Supabase Auth already had the new email. The verification email outcome was not recorded.'
       WHERE id = r.id;
    ELSE
      UPDATE public.admin_auth_audit_log
         SET status       = 'expired',
             completed_at = now(),
             error        = 'Lease expired before the outcome was recorded.'
       WHERE id = r.id;
    END IF;
    v_n := v_n + 1;
  END LOOP;
  RETURN v_n;
END;
$$;

REVOKE ALL ON FUNCTION public._admin_auth_audit_reconcile(UUID) FROM PUBLIC, anon, authenticated;


-- ────────────────────────────────────────────────────────────────────────────
-- 4. admin_reconcile_auth_audit(user_id) — admin entry point to the above
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_reconcile_auth_audit(p_user_id UUID)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Insufficient privilege: admin only.';
  END IF;
  IF p_user_id IS NULL THEN
    RETURN 0;
  END IF;
  RETURN public._admin_auth_audit_reconcile(p_user_id);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_reconcile_auth_audit(UUID) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.admin_reconcile_auth_audit(UUID) TO authenticated;


-- ────────────────────────────────────────────────────────────────────────────
-- 5. admin_preview_email_correction(user_id, current, new)
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_preview_email_correction(
  p_user_id       UUID,
  p_current_email TEXT,
  p_new_email     TEXT
) RETURNS TABLE (
  email_in_use               BOOLEAN,
  owned_orders_to_sync       INTEGER,
  guest_orders_new_email     INTEGER,
  guest_orders_current_email INTEGER
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_current TEXT := lower(btrim(p_current_email));
  v_new     TEXT := lower(btrim(p_new_email));
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Insufficient privilege: admin only.';
  END IF;

  IF v_new IS NULL OR char_length(v_new) > 254
     OR v_new !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' THEN
    RAISE EXCEPTION 'Invalid email.';
  END IF;

  IF p_user_id IS NULL OR v_current IS NULL OR NOT EXISTS (
    SELECT 1 FROM auth.users u WHERE u.id = p_user_id AND lower(u.email) = v_current
  ) THEN
    RAISE EXCEPTION 'Account not found.';
  END IF;

  IF v_new = v_current THEN
    RAISE EXCEPTION 'Email unchanged.';
  END IF;

  RETURN QUERY
    SELECT
      EXISTS (SELECT 1 FROM auth.users u WHERE lower(u.email) = v_new AND u.id <> p_user_id),
      (SELECT count(*)::INTEGER FROM public.orders o
        WHERE o.user_id = p_user_id AND lower(btrim(o.customer_email)) = v_current),
      (SELECT count(*)::INTEGER FROM public.orders o
        WHERE o.user_id IS NULL AND lower(btrim(o.customer_email)) = v_new),
      (SELECT count(*)::INTEGER FROM public.orders o
        WHERE o.user_id IS NULL AND lower(btrim(o.customer_email)) = v_current);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_preview_email_correction(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.admin_preview_email_correction(UUID, TEXT, TEXT) TO authenticated;


-- ────────────────────────────────────────────────────────────────────────────
-- 6. admin_begin_email_correction(user_id, current, new) -> audit log id
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_begin_email_correction(
  p_user_id       UUID,
  p_current_email TEXT,
  p_new_email     TEXT
) RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_admin_id   UUID := auth.uid();
  v_current    TEXT := lower(btrim(p_current_email));
  v_new        TEXT := lower(btrim(p_new_email));
  v_confirmed  TIMESTAMPTZ;
  v_sent       TIMESTAMPTZ;
  v_id         BIGINT;
  v_constraint TEXT;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Insufficient privilege: admin only.';
  END IF;

  IF v_new IS NULL OR char_length(v_new) > 254
     OR v_new !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' THEN
    RAISE EXCEPTION 'Invalid email.';
  END IF;

  IF p_user_id IS NULL OR v_current IS NULL OR v_current = '' THEN
    RAISE EXCEPTION 'Account not found.';
  END IF;

  SELECT u.email_confirmed_at, u.confirmation_sent_at
    INTO v_confirmed, v_sent
    FROM auth.users u
   WHERE u.id = p_user_id
     AND lower(u.email) = v_current;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Account not found.';
  END IF;

  IF v_new = v_current THEN
    RAISE EXCEPTION 'Email unchanged.';
  END IF;

  -- GoTrue would carry the confirmation over to the new address.
  IF v_confirmed IS NOT NULL THEN
    RAISE EXCEPTION 'Email already confirmed.';
  END IF;

  IF EXISTS (SELECT 1 FROM auth.users u WHERE lower(u.email) = v_new AND u.id <> p_user_id) THEN
    RAISE EXCEPTION 'Email already in use.';
  END IF;

  PERFORM public._admin_auth_audit_reconcile(p_user_id);

  BEGIN
    INSERT INTO public.admin_auth_audit_log
           (actor_id, action, target_user_id, target_email, new_email, prior_confirmation_sent_at)
    VALUES (v_admin_id, 'email.correct', p_user_id, v_current, v_new, v_sent)
    RETURNING id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
    IF v_constraint = 'uq_admin_auth_audit_log_pending_new_email' THEN
      RAISE EXCEPTION 'Email already in use.';
    END IF;
    RAISE EXCEPTION 'Operation already in progress.';
  END;

  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_begin_email_correction(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.admin_begin_email_correction(UUID, TEXT, TEXT) TO authenticated;


-- ────────────────────────────────────────────────────────────────────────────
-- 7. admin_begin_verification_resend(user_id, email) -> audit log id
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_begin_verification_resend(
  p_user_id UUID,
  p_email   TEXT
) RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_admin_id  UUID := auth.uid();
  v_email     TEXT := lower(btrim(p_email));
  v_confirmed TIMESTAMPTZ;
  v_sent      TIMESTAMPTZ;
  v_id        BIGINT;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Insufficient privilege: admin only.';
  END IF;

  IF p_user_id IS NULL OR v_email IS NULL OR v_email = '' THEN
    RAISE EXCEPTION 'Account not found.';
  END IF;

  SELECT u.email_confirmed_at, u.confirmation_sent_at
    INTO v_confirmed, v_sent
    FROM auth.users u
   WHERE u.id = p_user_id
     AND lower(u.email) = v_email;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Account not found.';
  END IF;

  IF v_confirmed IS NOT NULL THEN
    RAISE EXCEPTION 'Email already confirmed.';
  END IF;

  PERFORM public._admin_auth_audit_reconcile(p_user_id);

  BEGIN
    INSERT INTO public.admin_auth_audit_log
           (actor_id, action, target_user_id, target_email, prior_confirmation_sent_at)
    VALUES (v_admin_id, 'email.resend_verification', p_user_id, v_email, v_sent)
    RETURNING id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'Operation already in progress.';
  END;

  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_begin_verification_resend(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.admin_begin_verification_resend(UUID, TEXT) TO authenticated;


-- ────────────────────────────────────────────────────────────────────────────
-- 8. admin_finish_auth_operation(log_id, status, error, verification_email)
--    -> order contact emails synced (corrections only; 0 otherwise)
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_finish_auth_operation(
  p_log_id             BIGINT,
  p_status             TEXT,
  p_error              TEXT DEFAULT NULL,
  p_verification_email TEXT DEFAULT NULL
) RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_row        public.admin_auth_audit_log%ROWTYPE;
  v_auth_email TEXT;
  v_confirmed  TIMESTAMPTZ;
  v_sent       TIMESTAMPTZ;
  v_mailed     BOOLEAN;
  v_verif      TEXT;
  v_synced     INTEGER := 0;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Insufficient privilege: admin only.';
  END IF;

  SELECT * INTO v_row
    FROM public.admin_auth_audit_log
   WHERE id = p_log_id
     AND actor_id = auth.uid()
     AND status = 'pending'
     AND action IN ('email.correct', 'email.resend_verification')
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Audit entry not found.';
  END IF;

  SELECT lower(u.email), u.email_confirmed_at, u.confirmation_sent_at
    INTO v_auth_email, v_confirmed, v_sent
    FROM auth.users u
   WHERE u.id = v_row.target_user_id;

  -- Did GoTrue really send a confirmation since the row was opened?
  v_mailed := v_sent IS NOT NULL
              AND (v_row.prior_confirmation_sent_at IS NULL
                   OR v_sent > v_row.prior_confirmation_sent_at);

  IF v_row.action = 'email.correct' THEN
    IF p_status IS NULL OR p_status NOT IN ('succeeded', 'failed')
       OR (p_verification_email IS NOT NULL AND p_verification_email NOT IN ('sent', 'failed')) THEN
      RAISE EXCEPTION 'Invalid audit status.';
    END IF;

    IF p_status = 'succeeded' THEN
      IF v_auth_email IS DISTINCT FROM v_row.new_email THEN
        RAISE EXCEPTION 'Email was not changed.';
      END IF;
      IF p_verification_email = 'sent' AND NOT v_mailed THEN
        RAISE EXCEPTION 'Verification email not sent.';
      END IF;
      v_verif  := p_verification_email;
      v_synced := public._admin_sync_order_contact_email(
                    v_row.target_user_id, v_row.target_email, v_row.new_email);
    ELSE
      IF v_auth_email IS NOT DISTINCT FROM v_row.new_email THEN
        RAISE EXCEPTION 'Email was changed.';
      END IF;
      v_verif := NULL;
    END IF;

  ELSE -- email.resend_verification
    IF p_status IS NULL OR p_status NOT IN ('succeeded', 'failed', 'already_confirmed') THEN
      RAISE EXCEPTION 'Invalid audit status.';
    END IF;
    IF p_status = 'succeeded' AND NOT v_mailed THEN
      RAISE EXCEPTION 'Verification email not sent.';
    END IF;
    IF p_status = 'already_confirmed' AND v_confirmed IS NULL THEN
      RAISE EXCEPTION 'Email is not confirmed.';
    END IF;
    v_verif := CASE p_status WHEN 'succeeded' THEN 'sent' WHEN 'failed' THEN 'failed' END;
  END IF;

  UPDATE public.admin_auth_audit_log
     SET status             = p_status,
         error              = left(NULLIF(btrim(p_error), ''), 500),
         verification_email = v_verif,
         orders_synced      = CASE WHEN action = 'email.correct' AND p_status = 'succeeded'
                                   THEN v_synced END,
         completed_at       = now()
   WHERE id = p_log_id;

  RETURN v_synced;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_finish_auth_operation(BIGINT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.admin_finish_auth_operation(BIGINT, TEXT, TEXT, TEXT) TO authenticated;


-- ────────────────────────────────────────────────────────────────────────────
-- 9. admin_begin_email_confirmation — replaced (20261208000100): same checks
--    and messages, but the shared per-account lock + reconciliation.
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_begin_email_confirmation(
  p_user_id UUID,
  p_email   TEXT
) RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_admin_id  UUID := auth.uid();
  v_email     TEXT := lower(btrim(p_email));
  v_confirmed TIMESTAMPTZ;
  v_id        BIGINT;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Insufficient privilege: admin only.';
  END IF;

  IF p_user_id IS NULL OR v_email IS NULL OR v_email = '' THEN
    RAISE EXCEPTION 'Account not found.';
  END IF;

  SELECT u.email_confirmed_at
    INTO v_confirmed
    FROM auth.users u
   WHERE u.id = p_user_id
     AND lower(u.email) = v_email;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Account not found.';
  END IF;

  IF v_confirmed IS NOT NULL THEN
    RAISE EXCEPTION 'Email already confirmed.';
  END IF;

  PERFORM public._admin_auth_audit_reconcile(p_user_id);

  BEGIN
    INSERT INTO public.admin_auth_audit_log
           (actor_id, action, target_user_id, target_email)
    VALUES (v_admin_id, 'email.confirm_manual', p_user_id, v_email)
    RETURNING id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'Confirmation already in progress.';
  END;

  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_begin_email_confirmation(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.admin_begin_email_confirmation(UUID, TEXT) TO authenticated;


-- ============================================================================
-- VERIFICATION QUERIES — run after the migration
-- ============================================================================
-- 1. New columns + constraints (expect 4 columns, 4 constraints):
--    SELECT column_name FROM information_schema.columns
--     WHERE table_schema = 'public' AND table_name = 'admin_auth_audit_log'
--       AND column_name IN ('new_email', 'verification_email', 'orders_synced',
--                           'prior_confirmation_sent_at');
--    SELECT conname FROM pg_constraint
--     WHERE conrelid = 'public.admin_auth_audit_log'::regclass
--       AND conname IN ('admin_auth_audit_log_action_check', 'admin_auth_audit_log_new_email',
--                       'admin_auth_audit_log_verification_email', 'admin_auth_audit_log_orders_synced');
--
-- 2. Locks: per-user index present, old per-action index gone (expect 2 rows):
--    SELECT indexname FROM pg_indexes
--     WHERE tablename = 'admin_auth_audit_log' AND indexname LIKE 'uq_%';
--
-- 3. No API role can run the helpers; anon can run none of the RPCs
--    (expect every column false):
--    SELECT p.proname,
--           has_function_privilege('anon', p.oid, 'EXECUTE')          AS anon,
--           has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authed
--      FROM pg_proc p
--     WHERE p.proname IN ('_admin_sync_order_contact_email', '_admin_auth_audit_reconcile');
--    SELECT p.proname, has_function_privilege('anon', p.oid, 'EXECUTE')
--      FROM pg_proc p
--     WHERE p.proname IN ('admin_preview_email_correction', 'admin_begin_email_correction',
--                         'admin_begin_verification_resend', 'admin_finish_auth_operation',
--                         'admin_reconcile_auth_audit', 'admin_begin_email_confirmation');
--
-- 4. Behavioural suites (both roll back everything they create):
--    supabase/tests/20261208000200_admin_email_correction_test.sql
--    supabase/tests/20261208000100_admin_email_verification_test.sql  (still passes)
