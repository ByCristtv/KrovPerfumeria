-- ============================================================================
-- DB-LEVEL TEST SUITE -- Level coupons are available when issued
-- (migration 20261129000100_level_coupons_auto_assign.sql)
-- ============================================================================
-- HOW TO RUN
--   Paste this whole file into the Supabase SQL Editor of the TESTING project
--   and run it AFTER applying the migration (and 20261109000100/0200 +
--   20261110000100, which it builds on).
--
--   Everything happens inside BEGIN ... ROLLBACK: test users, coupon
--   definitions, orders and XP never survive the script, pass or fail.
--   It briefly disables two triggers INSIDE the transaction to fabricate
--   legacy states (rolled back too) — that takes a table lock, so run it on
--   TESTING, not on production under traffic.
--
--   PASS -> the final SELECT prints "ALL AUTO-ASSIGN COUPON TESTS PASSED".
--   FAIL -> `assertion failed` naming the test; everything rolls back.
--
-- WHAT IT NEEDS
--   At least 2 levels, and one active non-decant variant priced >= ₡1.000.
--
-- WHAT IS COVERED
--   A1  reaching a level issues the reward already AVAILABLE ('claimed',
--       claimed_at set) and NOT redeemed (no used_at / order)
--   A2  a customer one XP short receives nothing
--   A3  more XP never duplicates the coupon
--   A4  XP is untouched by issuance (no XP event, balance unchanged)
--   A5  claim_user_coupon is a harmless no-op on an auto-assigned coupon
--   A6  the admin applies the never-claimed coupon to a manual order
--   A7  ...and cannot apply it to a second order
--   A8  a denied order hands the coupon back, available, and it can be re-used
--   A9  other issuance sources keep their source and become available too;
--       an explicit claimed_at is preserved
--   B1  backfill: a coupon waiting for a claim becomes available
--   B2  backfill: one that waited past its deadline becomes 'expired', and the
--       admin still cannot spend it
--   B3  backfill: claimed / used / expired rows are untouched
--   B4  backfill: a level reached without its unlock being recorded is repaired
--   B5  backfill: a customer below the threshold still gets nothing
--   B6  backfill: a second run changes nothing (all counters 0), no duplicates,
--       no 'unlocked' row left anywhere
--   B7  the repaired coupon is spendable by the admin
--   G1  the backfill and the coupon-lifecycle internals are not callable by
--       API roles
-- ============================================================================

BEGIN;

-- ── helpers (temp functions: they vanish with the session) ──────────────────
CREATE OR REPLACE FUNCTION pg_temp.act_as(p_user UUID) RETURNS VOID
LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM set_config(
    'request.jwt.claims',
    json_build_object('sub', p_user::text, 'role', 'authenticated')::text,
    true
  );
END $f$;

CREATE OR REPLACE FUNCTION pg_temp.try(p_sql TEXT) RETURNS TEXT
LANGUAGE plpgsql AS $f$
BEGIN
  EXECUTE p_sql;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RETURN SQLERRM;
END $f$;

CREATE OR REPLACE FUNCTION pg_temp.make_user(p_id UUID, p_email TEXT) RETURNS VOID
LANGUAGE plpgsql AS $f$
BEGIN
  INSERT INTO auth.users (
    id, instance_id, aud, role, email, encrypted_password,
    email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at
  ) VALUES (
    p_id, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
    p_email, 'x', now(), '{"provider":"email","providers":["email"]}'::jsonb,
    json_build_object('full_name', p_email)::jsonb, now(), now()
  );
END $f$;

-- A coupon definition. Inactive ones are never issued by XP, so the legacy
-- fixtures below cannot be confused with what the triggers produce.
CREATE OR REPLACE FUNCTION pg_temp.def(
  p_code TEXT, p_level INT, p_active BOOLEAN, p_min NUMERIC DEFAULT 0
) RETURNS UUID
LANGUAGE plpgsql AS $f$
DECLARE v_id UUID;
BEGIN
  INSERT INTO public.coupons
    (code, name, description, discount_type, discount_value, min_order_subtotal,
     level_required, is_active)
  VALUES (p_code, 'PG ' || p_code, NULL, 'percentage', 10, p_min, p_level, p_active)
  RETURNING id INTO v_id;
  RETURN v_id;
END $f$;

CREATE OR REPLACE FUNCTION pg_temp.issue(
  p_user UUID, p_def UUID, p_status TEXT,
  p_expires TIMESTAMPTZ DEFAULT NULL, p_source TEXT DEFAULT 'legacy',
  p_claimed_at TIMESTAMPTZ DEFAULT NULL
) RETURNS UUID
LANGUAGE plpgsql AS $f$
DECLARE v_id UUID;
BEGIN
  INSERT INTO public.user_coupons
    (user_id, coupon_id, status, expires_at, issue_source, claimed_at, used_at)
  VALUES (p_user, p_def, p_status, p_expires, p_source, p_claimed_at,
          CASE WHEN p_status = 'used' THEN now() END)
  RETURNING id INTO v_id;
  RETURN v_id;
END $f$;

CREATE OR REPLACE FUNCTION pg_temp.payload(
  p_tag TEXT, p_variant UUID, p_user UUID, p_coupon UUID
) RETURNS JSONB
LANGUAGE sql AS $f$
  SELECT jsonb_strip_nulls(jsonb_build_object(
    'customer', jsonb_build_object('name', 'PG Auto ' || p_tag, 'phone', '00000000',
                                   'user_id', p_user),
    'shipping', jsonb_build_object('address', '100m sur del parque', 'canton_code', '702',
                                   'canton_name', 'Pococí', 'province_name', 'Limón',
                                   'district', 'Guápiles', 'free_local_delivery', FALSE),
    'items', jsonb_build_array(jsonb_build_object('variant_id', p_variant, 'quantity', 1)),
    'shipping_method', 'pickup',
    'user_coupon_id', p_coupon
  ))
$f$;

DO $$
DECLARE
  v_admin UUID := gen_random_uuid();
  v_ana   UUID := gen_random_uuid();   -- reaches level 2 normally
  v_beto  UUID := gen_random_uuid();   -- one XP short
  v_caro  UUID := gen_random_uuid();   -- legacy coupon states
  v_dani  UUID := gen_random_uuid();   -- reached level 2, unlock never recorded

  v_l2 INT;  v_x2 INT;
  v_variant UUID;  v_price NUMERIC(12,2);

  d_auto UUID;                          -- active reward on level 2
  d_wait UUID; d_lapsed UUID; d_claimed UUID; d_used UUID; d_expired UUID; d_retro UUID;
  uc_ana UUID; uc_wait UUID; uc_lapsed UUID; uc_claimed UUID; uc_used UUID;
  uc_expired UUID; uc_retro UUID; uc_dani UUID;

  v_res   JSONB;
  v_err   TEXT;
  v_order UUID;
  v_row   RECORD;
  v_xp    INT;
BEGIN
  -- ══ ARRANGE ═══════════════════════════════════════════════════════════════
  SELECT level_number, required_xp INTO v_l2, v_x2
    FROM public.levels ORDER BY level_number OFFSET 1 LIMIT 1;
  ASSERT v_l2 IS NOT NULL AND v_x2 >= 1, 'precondition: a second level with required_xp >= 1';

  SELECT pv.id,
         CASE WHEN pv.is_on_offer AND pv.offer_price IS NOT NULL THEN pv.offer_price ELSE pv.price END
    INTO v_variant, v_price
    FROM public.product_variants pv
   WHERE pv.is_active
     AND pv.product_type <> 'decant'
     AND CASE WHEN pv.is_on_offer AND pv.offer_price IS NOT NULL THEN pv.offer_price ELSE pv.price END >= 1000
   ORDER BY pv.stock DESC
   LIMIT 1;
  ASSERT v_variant IS NOT NULL, 'precondition: one active non-decant variant priced >= 1000';
  UPDATE public.product_variants SET stock = stock + 10 WHERE id = v_variant;

  PERFORM pg_temp.make_user(v_admin, 'pgauto-admin@krov.test');
  PERFORM pg_temp.make_user(v_ana,   'pgauto-ana@krov.test');
  PERFORM pg_temp.make_user(v_beto,  'pgauto-beto@krov.test');
  PERFORM pg_temp.make_user(v_caro,  'pgauto-caro@krov.test');
  PERFORM pg_temp.make_user(v_dani,  'pgauto-dani@krov.test');
  UPDATE public.profiles SET role = 'admin' WHERE id = v_admin;

  d_auto := pg_temp.def('PGAUTO-L2', v_l2, TRUE);

  -- ══ A1. Reaching the level issues an AVAILABLE coupon ════════════════════
  UPDATE public.profiles SET experience_points = v_x2 WHERE id = v_ana;
  SELECT * INTO v_row FROM public.user_coupons WHERE user_id = v_ana AND coupon_id = d_auto;
  ASSERT FOUND, 'A1a: coupon issued on reaching the level';
  uc_ana := v_row.id;
  ASSERT v_row.status = 'claimed', format('A1b: stored as available, got %s', v_row.status);
  ASSERT v_row.claimed_at IS NOT NULL AND v_row.claimed_at = v_row.unlocked_at,
    'A1c: available since it was issued';
  ASSERT v_row.used_at IS NULL AND v_row.used_order_id IS NULL
     AND v_row.payment_confirmed_at IS NULL, 'A1d: NOT redeemed by issuance';
  ASSERT v_row.issue_source = 'level_unlock', format('A1e: source, got %s', v_row.issue_source);
  ASSERT v_row.coupon_code = 'PGAUTO-L2', 'A1f: terms snapshotted as before';

  -- ══ A2. One XP short: nothing ═════════════════════════════════════════════
  UPDATE public.profiles SET experience_points = v_x2 - 1 WHERE id = v_beto;
  ASSERT NOT EXISTS (SELECT 1 FROM public.user_coupons WHERE user_id = v_beto AND coupon_id = d_auto),
    'A2: below the threshold receives nothing';

  -- ══ A3. More XP, no duplicate ═════════════════════════════════════════════
  UPDATE public.profiles SET experience_points = experience_points + 50 WHERE id = v_ana;
  ASSERT (SELECT count(*) FROM public.user_coupons WHERE user_id = v_ana AND coupon_id = d_auto) = 1,
    'A3: still exactly one copy';

  -- ══ A4. XP untouched by issuance ══════════════════════════════════════════
  ASSERT (SELECT experience_points FROM public.profiles WHERE id = v_ana) = v_x2 + 50,
    'A4a: XP balance is exactly what was set';
  ASSERT NOT EXISTS (SELECT 1 FROM public.profile_experience_events WHERE user_id = v_ana),
    'A4b: issuance wrote no XP event';

  -- ══ A5. Legacy claim RPC is a no-op ═══════════════════════════════════════
  PERFORM pg_temp.act_as(v_ana);
  v_res := public.claim_user_coupon(uc_ana);
  ASSERT v_res->>'status' = 'claimed' AND NOT (v_res->>'claimed')::BOOLEAN,
    format('A5: already available, got %s', v_res);

  -- ══ A6. Admin applies the never-claimed coupon ════════════════════════════
  PERFORM pg_temp.act_as(v_admin);
  v_res   := public.place_admin_order(pg_temp.payload('a6', v_variant, v_ana, uc_ana));
  v_order := (v_res->>'order_id')::UUID;
  ASSERT (v_res->>'discount')::NUMERIC = ROUND(v_price * 10 / 100), format('A6a: got %s', v_res);
  SELECT * INTO v_row FROM public.user_coupons WHERE id = uc_ana;
  ASSERT v_row.status = 'used' AND v_row.used_order_id = v_order, 'A6b: spent on this order';

  -- ══ A7. Not twice ═════════════════════════════════════════════════════════
  v_err := pg_temp.try(format('SELECT public.place_admin_order(%L::jsonb)',
                              pg_temp.payload('a7', v_variant, v_ana, uc_ana)));
  ASSERT v_err = 'coupon_not_available', format('A7a: got %s', v_err);
  ASSERT (SELECT count(*) FROM public.orders WHERE user_coupon_id = uc_ana) = 1, 'A7b: one order holds it';

  -- ══ A8. Denied order hands it back, re-usable ═════════════════════════════
  UPDATE public.orders SET order_status = 'denied' WHERE id = v_order;
  SELECT * INTO v_row FROM public.user_coupons WHERE id = uc_ana;
  ASSERT v_row.status = 'claimed' AND v_row.used_order_id IS NULL, 'A8a: available again';
  v_res := public.place_admin_order(pg_temp.payload('a8', v_variant, v_ana, uc_ana));
  ASSERT (SELECT used_order_id FROM public.user_coupons WHERE id = uc_ana) = (v_res->>'order_id')::UUID,
    'A8b: re-spent on the new order';

  -- ══ A9. Other sources ═════════════════════════════════════════════════════
  d_retro  := pg_temp.def('PGAUTO-RETRO', v_l2, FALSE);
  uc_retro := pg_temp.issue(v_beto, d_retro, 'unlocked', NULL, 'retroactive');
  SELECT * INTO v_row FROM public.user_coupons WHERE id = uc_retro;
  ASSERT v_row.status = 'claimed' AND v_row.issue_source = 'retroactive' AND v_row.claimed_at IS NOT NULL,
    'A9a: retroactive issue is available and keeps its source';
  d_claimed  := pg_temp.def('PGAUTO-CLAIMED', v_l2, FALSE);
  uc_claimed := pg_temp.issue(v_caro, d_claimed, 'claimed', NULL, 'legacy', '2026-01-01T00:00:00Z');
  ASSERT (SELECT claimed_at FROM public.user_coupons WHERE id = uc_claimed) = '2026-01-01T00:00:00Z'::timestamptz,
    'A9b: an explicit claimed_at is preserved';

  -- ══ B. Backfill — fabricate the pre-migration states ══════════════════════
  d_wait    := pg_temp.def('PGAUTO-WAIT',    v_l2, FALSE);
  d_lapsed  := pg_temp.def('PGAUTO-LAPSED',  v_l2, FALSE);
  d_used    := pg_temp.def('PGAUTO-USED',    v_l2, FALSE);
  d_expired := pg_temp.def('PGAUTO-EXPIRED', v_l2, FALSE);

  ALTER TABLE public.user_coupons DISABLE TRIGGER trg_user_coupons_auto_assign;
  uc_wait    := pg_temp.issue(v_caro, d_wait,    'unlocked');
  uc_lapsed  := pg_temp.issue(v_caro, d_lapsed,  'unlocked', now() - interval '1 day');
  uc_used    := pg_temp.issue(v_caro, d_used,    'used');
  uc_expired := pg_temp.issue(v_caro, d_expired, 'expired', now() - interval '2 days');
  ALTER TABLE public.user_coupons ENABLE TRIGGER trg_user_coupons_auto_assign;
  ASSERT (SELECT status FROM public.user_coupons WHERE id = uc_wait) = 'unlocked',
    'precondition: legacy unlocked row fabricated';

  -- Dani reaches level 2 and the XP trigger's work is "lost" — exactly the
  -- state its swallowed-error path leaves (both inserts roll back together).
  UPDATE public.profiles SET experience_points = v_x2 WHERE id = v_dani;
  DELETE FROM public.user_coupons
   WHERE user_id = v_dani AND level_required = v_l2;
  DELETE FROM public.profile_level_unlocks
   WHERE user_id = v_dani AND level_number = v_l2;
  ASSERT NOT EXISTS (SELECT 1 FROM public.user_coupons WHERE user_id = v_dani AND coupon_id = d_auto)
     AND NOT EXISTS (SELECT 1 FROM public.profile_level_unlocks WHERE user_id = v_dani AND level_number = v_l2),
    'precondition: dani reached the level without unlock or coupon';

  v_res := public.assign_unlocked_level_coupons();
  ASSERT (v_res->>'made_available')::INT >= 1 AND (v_res->>'expired')::INT >= 1
     AND (v_res->>'coupons_issued')::INT >= 1, format('B0: counters, got %s', v_res);

  -- ══ B1. Waiting → available ═══════════════════════════════════════════════
  SELECT * INTO v_row FROM public.user_coupons WHERE id = uc_wait;
  ASSERT v_row.status = 'claimed' AND v_row.claimed_at = v_row.unlocked_at
     AND v_row.used_at IS NULL, 'B1: available since it was unlocked, not redeemed';

  -- ══ B2. Lapsed → expired, and stays unspendable ═══════════════════════════
  ASSERT (SELECT status FROM public.user_coupons WHERE id = uc_lapsed) = 'expired', 'B2a: expired';
  v_err := pg_temp.try(format('SELECT public.place_admin_order(%L::jsonb)',
                              pg_temp.payload('b2', v_variant, v_caro, uc_lapsed)));
  ASSERT v_err = 'coupon_expired', format('B2b: got %s', v_err);

  -- ══ B3. Other states untouched ════════════════════════════════════════════
  ASSERT (SELECT claimed_at FROM public.user_coupons WHERE id = uc_claimed) = '2026-01-01T00:00:00Z'::timestamptz,
    'B3a: claimed row untouched';
  ASSERT (SELECT status FROM public.user_coupons WHERE id = uc_used) = 'used', 'B3b: used stays used';
  ASSERT (SELECT status FROM public.user_coupons WHERE id = uc_expired) = 'expired', 'B3c: expired stays expired';
  v_err := pg_temp.try(format('SELECT public.place_admin_order(%L::jsonb)',
                              pg_temp.payload('b3', v_variant, v_caro, uc_used)));
  ASSERT v_err = 'coupon_not_available', format('B3d: a used coupon cannot be spent, got %s', v_err);

  -- ══ B4. Missed unlock repaired ════════════════════════════════════════════
  SELECT * INTO v_row FROM public.user_coupons WHERE user_id = v_dani AND coupon_id = d_auto;
  ASSERT FOUND AND v_row.status = 'claimed', 'B4a: dani now holds the level reward, available';
  uc_dani := v_row.id;
  ASSERT (SELECT source FROM public.profile_level_unlocks WHERE user_id = v_dani AND level_number = v_l2) = 'repair',
    'B4b: unlock recorded as a repair';

  -- ══ B5. Below the threshold still nothing ═════════════════════════════════
  ASSERT NOT EXISTS (SELECT 1 FROM public.user_coupons WHERE user_id = v_beto AND coupon_id = d_auto),
    'B5: backfill grants nothing below the threshold';

  -- ══ B6. Idempotent ════════════════════════════════════════════════════════
  v_res := public.assign_unlocked_level_coupons();
  ASSERT v_res = '{"coupons_issued":0,"customers_reached":0,"made_available":0,"expired":0}'::jsonb,
    format('B6a: second run is a no-op, got %s', v_res);
  ASSERT NOT EXISTS (SELECT 1 FROM public.user_coupons GROUP BY user_id, coupon_id HAVING count(*) > 1),
    'B6b: no duplicate coupons';
  ASSERT NOT EXISTS (SELECT 1 FROM public.user_coupons WHERE status = 'unlocked'),
    'B6c: no coupon left waiting for a claim';
  SELECT experience_points INTO v_xp FROM public.profiles WHERE id = v_dani;
  ASSERT v_xp = v_x2, 'B6d: backfill never touches XP';

  -- ══ B7. Repaired coupon is spendable ══════════════════════════════════════
  v_res := public.place_admin_order(pg_temp.payload('b7', v_variant, v_dani, uc_dani));
  ASSERT (SELECT status FROM public.user_coupons WHERE id = uc_dani) = 'used', format('B7: got %s', v_res);

  -- ══ G1. Not callable by API roles ═════════════════════════════════════════
  ASSERT NOT has_function_privilege('authenticated', 'public.assign_unlocked_level_coupons()', 'EXECUTE')
     AND NOT has_function_privilege('anon',          'public.assign_unlocked_level_coupons()', 'EXECUTE'),
    'G1a: backfill is service_role only';
  ASSERT NOT has_function_privilege('authenticated', 'public.release_order_coupon(uuid)', 'EXECUTE')
     AND NOT has_function_privilege('anon',          'public.release_order_coupon(uuid)', 'EXECUTE'),
    'G1b: release_order_coupon is service_role only';
  ASSERT NOT has_function_privilege('authenticated', 'public.expire_user_coupons()', 'EXECUTE')
     AND NOT has_function_privilege('anon',          'public.expire_user_coupons()', 'EXECUTE'),
    'G1c: expire_user_coupons is service_role only';
END $$;

SELECT 'ALL AUTO-ASSIGN COUPON TESTS PASSED' AS result;

ROLLBACK;
