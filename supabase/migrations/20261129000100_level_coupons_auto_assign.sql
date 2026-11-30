-- ============================================================================
-- 20261129000100_level_coupons_auto_assign.sql
-- Level coupons are AVAILABLE the moment they are issued — no "claim" step.
-- ============================================================================
-- REQUIRES 20261109000100_loyalty_reward_issuance.sql (sync_level_unlocks,
-- profile_level_unlocks). The admin order form additionally needs
-- 20261110000100 (place_admin_order spends coupons). Paste into the SQL Editor
-- of the TESTING project first; re-running the whole file is safe.
--
-- WHAT WAS THERE
--   Reaching a level already ISSUED the coupons automatically: the XP trigger
--   (trg_profiles_grant_level_coupons → unlock_reached_levels) inserts one
--   user_coupons row per active reward, with status 'unlocked'. Both spend
--   paths (apply_order_coupon for the web, place_admin_order through
--   redeem_user_coupon_for_order) accept 'unlocked' AND 'claimed'.
--   'claimed' was therefore a label, set only by the customer's "Reclamar"
--   button (claim_user_coupon) — but the UI presented 'unlocked' as "not yet
--   yours" ("Reclamar", "Sin reclamar"), which is what made the admin believe
--   a coupon could not be applied before the customer visited the website.
--
-- WHAT THIS CHANGES
--   1. ONE stored "available" state. Every issued coupon is stored as
--      'claimed' (= assigned and spendable), with claimed_at = the moment it
--      became available. A BEFORE INSERT/UPDATE trigger enforces it, so every
--      issuance path — the XP trigger, signup, sync after a threshold change,
--      the admin "retroactive" RPC, Studio — produces an available coupon
--      without each function body being copied and edited here.
--   2. assign_unlocked_level_coupons(): the idempotent backfill/repair.
--        a. issues coupons for levels a customer's XP reached but whose unlock
--           was never recorded (e.g. the XP trigger's swallowed-error path) —
--           under the EXISTING rule, via sync_level_unlocks('repair');
--        b. marks coupons that were waiting for a claim past their deadline as
--           'expired' (what the hourly sweep would do anyway);
--        c. turns every remaining 'unlocked' coupon into an available one.
--      Already claimed / used / expired coupons are never touched, nothing is
--      inserted twice (UNIQUE (user_id, coupon_id) + ON CONFLICT), and the
--      second run reports zeros.
--   3. Coupon-lifecycle internals locked to service_role: release_order_coupon
--      (would free a held coupon for re-use) and expire_user_coupons were only
--      revoked FROM PUBLIC, which Supabase's default privileges do not cover.
--
-- WHAT IT DELIBERATELY DOES NOT CHANGE
--   * Who earns what: rewards are still issued once, when a level is FIRST
--     reached, for the definitions active at that moment. A definition created
--     later is not retro-issued here (that stays the explicit admin action
--     "Emitir a clientes que ya alcanzaron el nivel").
--   * Spending, holds, payment sync, expiry, minimums, one coupon per order:
--     apply_order_coupon / redeem_user_coupon_for_order / release_order_coupon
--     are untouched. 'used' is still only set by a spend.
--   * The CHECK constraint keeps 'unlocked' as a legal value (older function
--     bodies still write it; the trigger rewrites it) and claim_user_coupon is
--     kept as a harmless no-op for a browser still running the previous build.
-- ============================================================================

BEGIN;

-- ── 0. Pre-flight ───────────────────────────────────────────────────────────
DO $$
BEGIN
  IF to_regprocedure('public.sync_level_unlocks(text)') IS NULL
     OR to_regclass('public.profile_level_unlocks') IS NULL THEN
    RAISE EXCEPTION 'Apply 20261109000100_loyalty_reward_issuance.sql before this migration.';
  END IF;
END $$;


-- ── 1. Issued = available ───────────────────────────────────────────────────
-- Not SECURITY DEFINER: it only rewrites the row being written.
CREATE OR REPLACE FUNCTION public.tg_user_coupons_auto_assign()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  -- WHEN clause guarantees NEW.status = 'unlocked'.
  NEW.status     := 'claimed';
  NEW.claimed_at := COALESCE(NEW.claimed_at, NEW.unlocked_at, now());
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.tg_user_coupons_auto_assign() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_user_coupons_auto_assign ON public.user_coupons;
CREATE TRIGGER trg_user_coupons_auto_assign
  BEFORE INSERT OR UPDATE OF status ON public.user_coupons
  FOR EACH ROW
  WHEN (NEW.status = 'unlocked')
  EXECUTE FUNCTION public.tg_user_coupons_auto_assign();

COMMENT ON COLUMN public.user_coupons.claimed_at IS
  'When the coupon became available to spend. Since 20261129000100 that is the moment it was issued (no manual claim).';


-- ── 2. Backfill / repair ────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.assign_unlocked_level_coupons()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_sync     JSONB;
  v_expired  INTEGER;
  v_promoted INTEGER;
BEGIN
  -- a. Levels reached but never recorded → issue their rewards (existing rule;
  --    customers below a threshold are never joined, see sync_level_unlocks).
  v_sync := public.sync_level_unlocks('repair');

  -- b. Waited for a claim past the deadline: expired, never revived.
  UPDATE public.user_coupons
     SET status = 'expired'
   WHERE status = 'unlocked'
     AND expires_at IS NOT NULL
     AND expires_at <= now();
  GET DIAGNOSTICS v_expired = ROW_COUNT;

  -- c. Everything else that was waiting for a claim is available now. The
  --    status guard makes a concurrent spend win: a row that became 'used'
  --    meanwhile no longer matches.
  UPDATE public.user_coupons
     SET status     = 'claimed',
         claimed_at = COALESCE(claimed_at, unlocked_at)
   WHERE status = 'unlocked';
  GET DIAGNOSTICS v_promoted = ROW_COUNT;

  RETURN jsonb_build_object(
    'coupons_issued',    COALESCE((v_sync->>'coupons_issued')::INTEGER, 0),
    'customers_reached', COALESCE((v_sync->>'customers_reached')::INTEGER, 0),
    'made_available',    v_promoted,
    'expired',           v_expired
  );
END;
$$;

REVOKE ALL     ON FUNCTION public.assign_unlocked_level_coupons() FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.assign_unlocked_level_coupons() TO service_role;

DO $$
DECLARE
  v_res JSONB;
BEGIN
  v_res := public.assign_unlocked_level_coupons();
  RAISE NOTICE 'assign_unlocked_level_coupons: %', v_res;
END $$;


-- ── 3. Lock coupon-lifecycle internals ──────────────────────────────────────
-- Only the SECURITY DEFINER trigger tg_orders_sync_coupon and pg_cron call
-- these; no API role ever should.
REVOKE ALL     ON FUNCTION public.release_order_coupon(UUID) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.release_order_coupon(UUID) TO service_role;
REVOKE ALL     ON FUNCTION public.expire_user_coupons()      FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.expire_user_coupons()      TO service_role;


-- ── 4. claim_user_coupon: kept for old browsers, no longer called ───────────
COMMENT ON FUNCTION public.claim_user_coupon(UUID) IS
  'DEPRECATED (20261129000100): coupons are available when issued. Kept as an idempotent no-op for clients still running the previous build; safe to drop once no deploy calls it.';

COMMIT;


-- ============================================================================
-- VERIFICATION QUERIES — run after the migration
-- ============================================================================
-- 1. No coupon is left waiting for a claim (expect 0):
--    SELECT count(*) FROM public.user_coupons WHERE status = 'unlocked';
--
-- 2. Status breakdown (no 'unlocked' row):
--    SELECT status, issue_source, count(*) FROM public.user_coupons GROUP BY 1, 2 ORDER BY 1, 2;
--
-- 3. Every available coupon says since when (expect 0):
--    SELECT count(*) FROM public.user_coupons WHERE status = 'claimed' AND claimed_at IS NULL;
--
-- 4. Every customer holds every reward of every level they reached (expect 0 rows):
--    SELECT u.user_id, c.code
--      FROM public.profile_level_unlocks u
--      JOIN public.coupons c ON c.level_required = u.level_number AND c.is_active
--     WHERE c.created_at <= u.unlocked_at
--       AND NOT EXISTS (SELECT 1 FROM public.user_coupons uc
--                        WHERE uc.user_id = u.user_id AND uc.coupon_id = c.id);
--
-- 5. Every level a customer's XP reached is recorded (expect 0 rows):
--    SELECT p.id, l.level_number
--      FROM public.profiles p JOIN public.levels l ON l.required_xp <= p.experience_points
--     WHERE NOT EXISTS (SELECT 1 FROM public.profile_level_unlocks u
--                        WHERE u.user_id = p.id AND u.level_number = l.level_number);
--
-- 6. Idempotent: a second run changes nothing (expect all four values 0):
--    SELECT public.assign_unlocked_level_coupons();
--
-- 7. Trigger present + grants (expect 1 row; then all false):
--    SELECT tgname FROM pg_trigger WHERE tgname = 'trg_user_coupons_auto_assign';
--    SELECT has_function_privilege('authenticated', 'public.assign_unlocked_level_coupons()', 'EXECUTE'),
--           has_function_privilege('authenticated', 'public.release_order_coupon(uuid)',     'EXECUTE'),
--           has_function_privilege('authenticated', 'public.expire_user_coupons()',          'EXECUTE'),
--           has_function_privilege('anon',          'public.release_order_coupon(uuid)',     'EXECUTE');
--
-- Then run supabase/tests/20261129000100_level_coupons_auto_assign_test.sql.
-- ============================================================================
