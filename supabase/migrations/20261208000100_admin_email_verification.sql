-- ============================================================================
-- 20261208000100_admin_email_verification.sql
-- Admin → Clientes → Verificar correo: an administrator can manually confirm
-- the email of a customer who registered but never completed the link.
--
-- WHAT THIS MIGRATION ADDS (the confirmation itself is NOT done in SQL)
--   The email is confirmed by the Next server through Supabase's official Admin
--   API — auth.admin.updateUserById(id, { email_confirm: true }) with the
--   service-role key. This migration only provides what that API lacks:
--
--   1. admin_auth_audit_log — append-only record of every manual confirmation
--      ATTEMPT: who, which account (id + email snapshot), when, and the outcome.
--      Same shape as loyalty_audit_log / giveaway_audit_log.
--
--   2. admin_find_auth_users_by_email(email) — exact, case-insensitive lookup
--      of auth.users ids. The Admin API has no "get by email" (listUsers only
--      pages through everyone), so this is the only scalable lookup. It returns
--      ids only; the Next server then reads each account through
--      auth.admin.getUserById, so Supabase Auth stays the source of truth for
--      the verification status. (admin_find_customer_by_email, 20261004000100,
--      is not reused: it INNER JOINs profiles — so it cannot find an account
--      whose profile is missing, one of the cases this tool must handle — and
--      it returns address data this screen has no use for.)
--
--   3. admin_begin_email_confirmation(user_id, email) — writes the audit row
--      BEFORE the privileged call and doubles as a per-account lock:
--        * a partial UNIQUE index allows one 'pending' row per account, so two
--          admins confirming the same account at once cannot both proceed —
--          the second gets "Confirmation already in progress.";
--        * it refuses an account that is already confirmed (read from
--          auth.users), so the second admin, arriving after the
--          first finished, is refused too and nothing is modified twice;
--        * a 'pending' row older than 2 minutes (server died mid-operation) is
--          marked 'expired' (outcome unknown) and no longer blocks.
--      Because the row is written first, no confirmation can happen through
--      the admin module without an audit row.
--
--   4. admin_finish_email_confirmation(log_id, status, error) — records the
--      outcome. Only the admin who opened the row can close it, only once, and
--      'succeeded' is refused unless auth.users really shows the email
--      confirmed (a caller cannot fabricate a success record).
--
-- SECURITY
--   * Every function is SECURITY DEFINER and checks is_admin() itself; they are
--     executed with the ADMIN'S OWN SESSION (not the service role), so
--     actor_id = auth.uid() is derived by the database and cannot be forged by
--     the application.
--   * EXECUTE is revoked from PUBLIC, anon AND authenticated explicitly, then
--     granted to authenticated only — Supabase's default privileges grant
--     EXECUTE on new public functions to anon/authenticated directly, so
--     "FROM PUBLIC" alone is not enough.
--   * The audit table has no INSERT/UPDATE/DELETE grant for API roles; admins
--     read it through RLS.
--
-- SIDE EFFECT TO BE AWARE OF (existing behaviour, unchanged)
--   Confirming an email fires on_auth_user_email_confirmed_claim
--   (20260525000400): guest orders placed with that email are attached to the
--   account. Manual confirmation therefore vouches that the registrant owns the
--   inbox — the admin UI says so and shows how many guest orders would be
--   attached (unclaimed_guest_orders below).
--
-- Error messages are matched by app/admin/clientes/verificar-correo/actions.ts
-- — change both together.
--
-- Depends on: is_admin(), profiles, orders.customer_email, auth.users.
-- Fully idempotent. Safe to re-run in Supabase Studio.
-- ============================================================================


-- ────────────────────────────────────────────────────────────────────────────
-- 1. admin_auth_audit_log
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.admin_auth_audit_log (
  id              BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- SET NULL: removing an admin account must not erase the trail.
  actor_id        UUID        REFERENCES public.profiles(id) ON DELETE SET NULL,
  action          TEXT        NOT NULL CHECK (action IN ('email.confirm_manual')),
  -- No FK to auth.users: the trail must outlive a deleted account.
  target_user_id  UUID        NOT NULL,
  target_email    TEXT        NOT NULL CHECK (char_length(target_email) BETWEEN 3 AND 320),
  status          TEXT        NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'succeeded', 'failed',
                                      'already_confirmed', 'expired')),
  error           TEXT        CHECK (error IS NULL OR char_length(error) <= 500),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at    TIMESTAMPTZ,
  CONSTRAINT admin_auth_audit_log_completion
    CHECK ((status = 'pending') = (completed_at IS NULL))
);

-- The per-account lock: at most one in-flight confirmation per account.
CREATE UNIQUE INDEX IF NOT EXISTS uq_admin_auth_audit_log_one_pending
  ON public.admin_auth_audit_log (target_user_id, action)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_admin_auth_audit_log_target
  ON public.admin_auth_audit_log (target_user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_admin_auth_audit_log_created
  ON public.admin_auth_audit_log (created_at DESC);

ALTER TABLE public.admin_auth_audit_log ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Admin auth audit: admins read" ON public.admin_auth_audit_log;
CREATE POLICY "Admin auth audit: admins read"
  ON public.admin_auth_audit_log FOR SELECT
  USING (public.is_admin());

REVOKE ALL ON public.admin_auth_audit_log FROM anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.admin_auth_audit_log FROM authenticated;
GRANT  SELECT ON public.admin_auth_audit_log TO authenticated;


-- ────────────────────────────────────────────────────────────────────────────
-- 2. admin_find_auth_users_by_email(email) -> (user_id, unclaimed_guest_orders)
-- ────────────────────────────────────────────────────────────────────────────
-- Exact match only (no LIKE: '_' and '%' are legal in emails). Normally one
-- row; more than one is possible only for SSO accounts, which Supabase lets
-- share an email.
CREATE OR REPLACE FUNCTION public.admin_find_auth_users_by_email(p_email TEXT)
RETURNS TABLE (user_id UUID, unclaimed_guest_orders INTEGER)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_email TEXT := lower(btrim(p_email));
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Insufficient privilege: admin only.';
  END IF;

  IF v_email IS NULL OR char_length(v_email) NOT BETWEEN 3 AND 320
     OR position('@' IN v_email) = 0 THEN
    RAISE EXCEPTION 'Invalid email.';
  END IF;

  RETURN QUERY
    SELECT u.id,
           (SELECT count(*)::INTEGER
              FROM public.orders o
             WHERE o.user_id IS NULL
               AND lower(o.customer_email) = v_email)
      FROM auth.users u
     WHERE lower(u.email) = v_email
     ORDER BY u.created_at
     LIMIT 10;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_find_auth_users_by_email(TEXT) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.admin_find_auth_users_by_email(TEXT) TO authenticated;


-- ────────────────────────────────────────────────────────────────────────────
-- 3. admin_begin_email_confirmation(user_id, email) -> audit log id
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

  -- The id and the email the admin saw must still describe the same account
  -- (the customer may have changed their email since the search). Plain read:
  -- auth.users belongs to Supabase Auth, so no row locks are taken on it here;
  -- the unique index below is the lock.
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

  -- Release abandoned leases (the server died between begin and finish).
  UPDATE public.admin_auth_audit_log
     SET status       = 'expired',
         completed_at = now(),
         error        = 'Lease expired before the outcome was recorded.'
   WHERE target_user_id = p_user_id
     AND action = 'email.confirm_manual'
     AND status = 'pending'
     AND created_at < now() - INTERVAL '2 minutes';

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


-- ────────────────────────────────────────────────────────────────────────────
-- 4. admin_finish_email_confirmation(log_id, status, error)
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_finish_email_confirmation(
  p_log_id BIGINT,
  p_status TEXT,
  p_error  TEXT DEFAULT NULL
) RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_target UUID;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Insufficient privilege: admin only.';
  END IF;

  IF p_status IS NULL OR p_status NOT IN ('succeeded', 'failed', 'already_confirmed') THEN
    RAISE EXCEPTION 'Invalid audit status.';
  END IF;

  SELECT target_user_id
    INTO v_target
    FROM public.admin_auth_audit_log
   WHERE id = p_log_id
     AND actor_id = auth.uid()
     AND status = 'pending'
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Audit entry not found.';
  END IF;

  -- A success record must match reality in Supabase Auth.
  IF p_status IN ('succeeded', 'already_confirmed') AND NOT EXISTS (
    SELECT 1 FROM auth.users u
     WHERE u.id = v_target AND u.email_confirmed_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Email is not confirmed.';
  END IF;

  UPDATE public.admin_auth_audit_log
     SET status       = p_status,
         error        = left(NULLIF(btrim(p_error), ''), 500),
         completed_at = now()
   WHERE id = p_log_id;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_finish_email_confirmation(BIGINT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.admin_finish_email_confirmation(BIGINT, TEXT, TEXT) TO authenticated;


-- ============================================================================
-- VERIFICATION QUERIES — run after the migration
-- ============================================================================
-- 1. Objects exist (expect 1 table, 3 SECURITY DEFINER functions):
--    SELECT to_regclass('public.admin_auth_audit_log');
--    SELECT proname, prosecdef FROM pg_proc
--     WHERE proname IN ('admin_find_auth_users_by_email',
--                       'admin_begin_email_confirmation',
--                       'admin_finish_email_confirmation');
--
-- 2. anon cannot execute any of them (expect three rows of `false`):
--    SELECT p.proname, has_function_privilege('anon', p.oid, 'EXECUTE')
--      FROM pg_proc p
--     WHERE p.proname IN ('admin_find_auth_users_by_email',
--                         'admin_begin_email_confirmation',
--                         'admin_finish_email_confirmation');
--
-- 3. API roles cannot write the audit table (expect false, false):
--    SELECT has_table_privilege('authenticated', 'public.admin_auth_audit_log', 'INSERT'),
--           has_table_privilege('anon',          'public.admin_auth_audit_log', 'SELECT');
--
-- 4. The lock index is in place:
--    SELECT indexdef FROM pg_indexes
--     WHERE indexname = 'uq_admin_auth_audit_log_one_pending';
--
-- 5. Full behavioural suite (rolls back everything it creates):
--    supabase/tests/20261208000100_admin_email_verification_test.sql
