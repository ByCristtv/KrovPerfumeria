-- ============================================================================
-- DB-LEVEL TEST SUITE -- Decant combos
-- (migrations 20261127000100 .. 20261127000500)
-- ============================================================================
-- HOW TO RUN
--   Paste this whole file into the Supabase SQL Editor (TESTING project first)
--   and run it AFTER applying all five 20261127 migrations.
--
--   Everything happens inside BEGIN ... ROLLBACK: the seeded brand, perfumes,
--   combos, users, orders, pool changes and stock movements never survive the
--   script, whether it passes or fails.
--
--   PASS -> the final SELECT prints "ALL DECANT COMBO TESTS PASSED".
--           Sections that need live checkout data (shipping zones) print a
--           NOTICE "SKIP" if the control purchase cannot be placed for a
--           non-stock reason.
--   FAIL -> the script aborts with `assertion failed` naming the test, and the
--           transaction rolls back.
--
-- HOW THE CALLER IS FAKED
--   auth.uid() reads request.jwt.claims; act_as()/act_as_guest() set it. For
--   GRANT tests the Postgres role is switched as well (SET LOCAL ROLE), the way
--   PostgREST does. Nothing is stubbed.
--
-- SEED (all inside the rolled-back transaction)
--   Perfumes P1, P2, P3 with decant pools 100 / 100 / 12 ml; P1 also sells a
--   plain 5 ml decant. Combo C (variants 5 ml and 10 ml). Combo X (for nesting
--   checks), combo E (no perfumes), product M (has a bottle).
--
-- WHAT IS COVERED
--   S1  enum value, constraints, RLS, no write policies, API grants
--   S2  a combo variant can never carry stock or be "Por encargo"
--   S3  admin_set_combo_items: admin only, 2..12, no duplicates, no self, only
--       combo-only products, no nesting (both directions), ordered replace
--   S4  get_combo_components: hidden perfumes still answered (with pool),
--       inactive combos only for admins, bounded input
--   S5  checkout (live place_order, guest): every pool drops by size*qty, one
--       deduction row per perfume, combo stock stays 0, a HIDDEN perfume does
--       not block the sale, one short pool fails the whole order atomically,
--       a combo without perfumes cannot be sold
--   S6  cancellation (restore_variant_stock): refunds what was TAKEN even after
--       the combo was edited, idempotent, a mixed plain-decant + combo order
--       refunds each pool exactly once
--   S7  manual admin orders (live place_admin_order) sell combos the same way
--   S8  the stock primitives are not callable through the API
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

CREATE OR REPLACE FUNCTION pg_temp.act_as_guest() RETURNS VOID
LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM set_config('request.jwt.claims', '', true);
END $f$;

-- Run a statement; NULL on success, otherwise "SQLSTATE: message".
CREATE OR REPLACE FUNCTION pg_temp.try(p_sql TEXT) RETURNS TEXT
LANGUAGE plpgsql AS $f$
BEGIN
  EXECUTE p_sql;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RETURN SQLSTATE || ': ' || SQLERRM;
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

CREATE OR REPLACE FUNCTION pg_temp.make_product(p_brand UUID, p_name TEXT, p_pool NUMERIC)
RETURNS UUID
LANGUAGE plpgsql AS $f$
DECLARE v_id UUID;
BEGIN
  INSERT INTO public.products (name, slug, brand_id, gender, concentration, decant_stock_ml)
  VALUES (p_name, 'combo-test-' || left(gen_random_uuid()::text, 12), p_brand, 'unisex', 'EDP', p_pool)
  RETURNING id INTO v_id;
  RETURN v_id;
END $f$;

CREATE OR REPLACE FUNCTION pg_temp.make_variant(
  p_product UUID, p_type public.product_type, p_ml NUMERIC, p_price NUMERIC, p_stock INT DEFAULT 0
) RETURNS UUID
LANGUAGE plpgsql AS $f$
DECLARE v_id UUID;
BEGIN
  INSERT INTO public.product_variants (product_id, product_type, size_ml, price, stock, sku)
  VALUES (p_product, p_type, p_ml, p_price, p_stock, 'COMBOTEST-' || left(gen_random_uuid()::text, 12))
  RETURNING id INTO v_id;
  RETURN v_id;
END $f$;

-- Web checkout payload (mirrors schemas/checkout.ts), any number of lines.
CREATE OR REPLACE FUNCTION pg_temp.web_payload(p_email TEXT, p_items JSONB) RETURNS JSONB
LANGUAGE sql AS $f$
  SELECT jsonb_build_object(
    'customer', jsonb_build_object('name', 'Combo Test', 'email', p_email, 'phone', '88888888'),
    'shipping', jsonb_build_object(
      'address', '100 metros sur de la iglesia',
      'canton_code', '101', 'canton_name', 'San Jose',
      'province_name', 'San Jose', 'district', 'Carmen'),
    'items', p_items)
$f$;

CREATE OR REPLACE FUNCTION pg_temp.line(p_variant UUID, p_qty INT) RETURNS JSONB
LANGUAGE sql AS $f$
  SELECT jsonb_build_object('variant_id', p_variant, 'quantity', p_qty)
$f$;

CREATE OR REPLACE FUNCTION pg_temp.pool(p_product UUID) RETURNS NUMERIC
LANGUAGE sql AS $f$
  SELECT decant_stock_ml FROM public.products WHERE id = p_product
$f$;

DO $$
DECLARE
  v_admin UUID := gen_random_uuid();
  v_cust  UUID := gen_random_uuid();
  v_email CONSTANT TEXT := 'combo-test@krov.test';

  v_brand UUID;
  p1 UUID; p2 UUID; p3 UUID;          -- perfumes (sources)
  p1_decant UUID;                     -- plain 5 ml decant of P1
  c UUID;  c5 UUID; c10 UUID;         -- combo C and its variants
  x UUID;  x5 UUID;                   -- combo X (nesting checks)
  e UUID;  e5 UUID;                   -- combo E (no perfumes)
  m UUID;                             -- product with a bottle

  v_err   TEXT;
  v_res   JSONB;
  v_payload JSONB;
  v_order1 UUID;                      -- C 5 ml x2
  v_order2 UUID;                      -- P1 decant x1 + C 10 ml x1
  v_n     INT;
  v_row   RECORD;
  v_checkout BOOLEAN := TRUE;         -- false -> S5/S6 skipped (no zone data)
BEGIN
  -- ══ ARRANGE (as postgres) ════════════════════════════════════════════════
  PERFORM pg_temp.make_user(v_admin, 'combo-admin@krov.test');
  PERFORM pg_temp.make_user(v_cust,  'combo-cust@krov.test');
  UPDATE public.profiles SET role = 'admin' WHERE id = v_admin;

  INSERT INTO public.brands (name, slug)
  VALUES ('Combo Test Brand ' || left(gen_random_uuid()::text, 8),
          'combo-test-brand-' || left(gen_random_uuid()::text, 8))
  RETURNING id INTO v_brand;

  p1 := pg_temp.make_product(v_brand, 'Combo Test P1', 100);
  p2 := pg_temp.make_product(v_brand, 'Combo Test P2', 100);
  p3 := pg_temp.make_product(v_brand, 'Combo Test P3', 12);
  p1_decant := pg_temp.make_variant(p1, 'decant', 5, 2000);

  c   := pg_temp.make_product(v_brand, 'Combo Test C', 0);
  c5  := pg_temp.make_variant(c, 'decant_combo', 5, 9000);
  c10 := pg_temp.make_variant(c, 'decant_combo', 10, 16000);

  x  := pg_temp.make_product(v_brand, 'Combo Test X', 0);
  x5 := pg_temp.make_variant(x, 'decant_combo', 5, 9000);

  e  := pg_temp.make_product(v_brand, 'Combo Test E', 0);
  e5 := pg_temp.make_variant(e, 'decant_combo', 5, 9000);

  m := pg_temp.make_product(v_brand, 'Combo Test M', 0);
  PERFORM pg_temp.make_variant(m, 'full_size', 100, 50000, 3);

  -- ══ S1. Schema, policies, grants ═════════════════════════════════════════
  ASSERT EXISTS (SELECT 1 FROM pg_enum
                  WHERE enumtypid = 'public.product_type'::regtype AND enumlabel = 'decant_combo'),
    'S1a: product_type must have decant_combo';

  SELECT count(*) INTO v_n FROM pg_constraint
   WHERE conrelid = 'public.product_variants'::regclass
     AND conname IN ('chk_decant_combo_zero_stock', 'chk_decant_combo_not_supplier_available')
     AND convalidated;
  ASSERT v_n = 2, format('S1b: both combo CHECKs must exist and be validated, found %s', v_n);

  ASSERT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.product_combo_items'::regclass),
    'S1c: RLS must be on for product_combo_items';
  ASSERT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.order_combo_deductions'::regclass),
    'S1d: RLS must be on for order_combo_deductions';

  SELECT count(*) INTO v_n FROM pg_policies
   WHERE schemaname = 'public'
     AND tablename IN ('product_combo_items', 'order_combo_deductions')
     AND cmd <> 'SELECT';
  ASSERT v_n = 0, format('S1e: the combo tables must have no write policies, found %s', v_n);

  ASSERT has_function_privilege('anon', 'public.get_combo_components(uuid[])', 'EXECUTE'),
    'S1f: anon must be able to read combo components';
  ASSERT NOT has_function_privilege('anon', 'public.admin_set_combo_items(uuid,uuid[])', 'EXECUTE'),
    'S1g: anon must not be able to call admin_set_combo_items';
  ASSERT NOT has_table_privilege('authenticated', 'public.product_combo_items', 'INSERT'),
    'S1h: authenticated must not hold INSERT on product_combo_items';
  ASSERT NOT has_table_privilege('authenticated', 'public.order_combo_deductions', 'INSERT'),
    'S1i: authenticated must not hold INSERT on order_combo_deductions';
  -- Read privileges (20261127000500): without them the RLS policies never apply.
  ASSERT has_table_privilege('anon', 'public.product_combo_items', 'SELECT')
     AND has_table_privilege('authenticated', 'public.product_combo_items', 'SELECT')
     AND has_table_privilege('service_role', 'public.product_combo_items', 'SELECT'),
    'S1j: product_combo_items must be readable by anon, authenticated and service_role (apply 20261127000500)';
  ASSERT has_table_privilege('authenticated', 'public.order_combo_deductions', 'SELECT')
     AND has_table_privilege('service_role', 'public.order_combo_deductions', 'SELECT'),
    'S1k: order_combo_deductions must be readable by authenticated and service_role (apply 20261127000500)';
  ASSERT NOT has_table_privilege('anon', 'public.order_combo_deductions', 'SELECT'),
    'S1l: anon must not read order_combo_deductions';

  -- ══ S2. Variant guards ═══════════════════════════════════════════════════
  v_err := pg_temp.try(format(
    'INSERT INTO public.product_variants (product_id, product_type, size_ml, price, stock, sku)
     VALUES (%L, ''decant_combo'', 5, 1000, 3, %L)', c, 'COMBOTEST-STOCK-' || left(gen_random_uuid()::text, 8)));
  ASSERT v_err LIKE '23514:%chk_decant_combo_zero_stock%',
    format('S2a: a combo variant with stock must be rejected by chk_decant_combo_zero_stock, got %s', v_err);

  v_err := pg_temp.try(format(
    'UPDATE public.product_variants SET supplier_available = true WHERE id = %L', c5));
  ASSERT v_err LIKE '23514:%chk_decant_combo_not_supplier_available%',
    format('S2b: a combo variant must never be supplier-available, got %s', v_err);

  -- ══ S3. admin_set_combo_items ════════════════════════════════════════════
  -- S3a: anon has no EXECUTE at all. (No pg_temp helper is called while the
  -- role is switched: API roles need not be able to reach the temp schema.)
  PERFORM pg_temp.act_as_guest();
  SET LOCAL ROLE anon;
  v_err := NULL;
  BEGIN
    PERFORM public.admin_set_combo_items(c, ARRAY[p1, p2]);
  EXCEPTION WHEN OTHERS THEN v_err := SQLSTATE; END;
  RESET ROLE;
  ASSERT v_err = '42501', format('S3a: anon must get permission denied, got %s', v_err);

  -- S3b: a customer reaches the function and is refused by it.
  PERFORM pg_temp.act_as(v_cust);
  v_err := pg_temp.try(format('SELECT public.admin_set_combo_items(%L, ARRAY[%L, %L]::uuid[])', c, p1, p2));
  ASSERT v_err LIKE '%Insufficient privilege%', format('S3b: customer must be refused, got %s', v_err);

  PERFORM pg_temp.act_as(v_admin);

  v_err := pg_temp.try(format('SELECT public.admin_set_combo_items(%L, ARRAY[%L]::uuid[])', c, p1));
  ASSERT v_err LIKE '%between 2 and 12%', format('S3c: one perfume must be rejected, got %s', v_err);

  v_err := pg_temp.try(format('SELECT public.admin_set_combo_items(%L, ARRAY[%L, %L]::uuid[])', c, p1, p1));
  ASSERT v_err LIKE '%twice%', format('S3d: duplicates must be rejected, got %s', v_err);

  v_err := pg_temp.try(format('SELECT public.admin_set_combo_items(%L, ARRAY[%L, %L]::uuid[])', c, c, p1));
  ASSERT v_err LIKE '%itself%', format('S3e: a combo containing itself must be rejected, got %s', v_err);

  v_err := pg_temp.try(format('SELECT public.admin_set_combo_items(%L, ARRAY[%L, %L]::uuid[])', m, p1, p2));
  ASSERT v_err LIKE '%not "Combo de decants"%',
    format('S3f: a product with a bottle cannot become a combo, got %s', v_err);

  v_err := pg_temp.try(format('SELECT public.admin_set_combo_items(%L, ARRAY[%L, %L]::uuid[])',
                              c, p1, gen_random_uuid()));
  ASSERT v_err LIKE '%Unknown perfume%', format('S3g: unknown ids must be rejected, got %s', v_err);

  -- S3h: happy path, order preserved (P3 first on purpose).
  v_res := public.admin_set_combo_items(c, ARRAY[p3, p1, p2]);
  ASSERT (v_res->>'items')::int = 3, format('S3h: expected 3 items, got %s', v_res);
  ASSERT (SELECT array_agg(source_product_id ORDER BY position)
            FROM public.product_combo_items WHERE combo_product_id = c) = ARRAY[p3, p1, p2],
    'S3i: perfumes must be stored in the given order';

  -- S3j: replace, not append.
  PERFORM public.admin_set_combo_items(x, ARRAY[p1, p2]);
  PERFORM public.admin_set_combo_items(x, ARRAY[p2, p3]);
  ASSERT (SELECT array_agg(source_product_id ORDER BY position)
            FROM public.product_combo_items WHERE combo_product_id = x) = ARRAY[p2, p3],
    'S3j: a second call must replace the list';

  -- S3k: a combo cannot be a perfume of another combo.
  v_err := pg_temp.try(format('SELECT public.admin_set_combo_items(%L, ARRAY[%L, %L]::uuid[])', c, x, p1));
  ASSERT v_err LIKE '%combos themselves%', format('S3k: nesting (combo as perfume) must be rejected, got %s', v_err);

  -- S3l: a product already used as a perfume cannot get its own list.
  --      (Forced row as postgres: the RPC itself never allows this shape.)
  RESET ROLE;
  INSERT INTO public.product_combo_items (combo_product_id, source_product_id) VALUES (m, x);
  v_err := pg_temp.try(format('SELECT public.admin_set_combo_items(%L, ARRAY[%L, %L]::uuid[])', x, p1, p2));
  ASSERT v_err LIKE '%cannot be nested%', format('S3l: a perfume of a combo cannot become a combo, got %s', v_err);
  DELETE FROM public.product_combo_items WHERE combo_product_id = m;

  -- ══ S4. get_combo_components ═════════════════════════════════════════════
  UPDATE public.products SET is_active = false WHERE id = p2;   -- P2 hidden from the catalog

  PERFORM pg_temp.act_as_guest();
  SET LOCAL ROLE anon;
  SELECT count(*) INTO v_n FROM public.get_combo_components(ARRAY[c]);
  ASSERT v_n = 3, format('S4a: anon must see all 3 perfumes of an active combo, got %s', v_n);
  SELECT * INTO v_row FROM public.get_combo_components(ARRAY[c]) WHERE source_product_id = p2;
  ASSERT v_row.is_listed = false AND v_row.decant_stock_ml = 100,
    format('S4b: a hidden perfume must be answered with is_listed=false and its pool, got %s', row_to_json(v_row));
  -- The ordinary table read cannot reach the hidden perfume -- the reason the RPC exists.
  ASSERT NOT EXISTS (SELECT 1 FROM public.products WHERE id = p2),
    'S4c: anon must not see the hidden perfume through the products table';
  RESET ROLE;

  UPDATE public.products SET is_active = false WHERE id = c;    -- combo itself hidden
  PERFORM pg_temp.act_as_guest();
  SET LOCAL ROLE anon;
  SELECT count(*) INTO v_n FROM public.get_combo_components(ARRAY[c]);
  RESET ROLE;
  ASSERT v_n = 0, format('S4d: an inactive combo must not be answered for anon, got %s rows', v_n);

  PERFORM pg_temp.act_as(v_admin);
  SELECT count(*) INTO v_n FROM public.get_combo_components(ARRAY[c]);
  ASSERT v_n = 3, format('S4e: admins must see inactive combos, got %s rows', v_n);
  UPDATE public.products SET is_active = true WHERE id = c;

  v_err := pg_temp.try(format('SELECT * FROM public.get_combo_components(%L::uuid[])',
                              (SELECT array_agg(gen_random_uuid()) FROM generate_series(1, 501))));
  ASSERT v_err LIKE '%at most 500%', format('S4f: oversized input must be rejected, got %s', v_err);

  -- ══ S5. Checkout through the live place_order (guest) ════════════════════
  -- P2 stays HIDDEN for this whole section: decision 3 says it must not matter.
  v_payload := pg_temp.web_payload(v_email, jsonb_build_array(pg_temp.line(c5, 2)));
  PERFORM pg_temp.act_as_guest();
  SET LOCAL ROLE anon;
  v_res := NULL; v_err := NULL;
  BEGIN
    v_res := public.place_order(v_payload);
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM; END;
  RESET ROLE;

  IF v_res IS NULL AND v_err NOT LIKE 'Insufficient%' THEN
    v_checkout := FALSE;
    RAISE NOTICE 'SKIP S5/S6: the control purchase failed for a non-stock reason (%). S1-S4, S7, S8 still ran.', v_err;
  ELSE
    ASSERT v_res IS NOT NULL, format('S5a: a combo with liquid must sell (P2 hidden), got %s', v_err);
    v_order1 := (v_res->>'order_id')::uuid;

    ASSERT pg_temp.pool(p1) = 90 AND pg_temp.pool(p2) = 90 AND pg_temp.pool(p3) = 2,
      format('S5b: each pool must drop by 5 ml x 2, got P1=%s P2=%s P3=%s',
             pg_temp.pool(p1), pg_temp.pool(p2), pg_temp.pool(p3));
    ASSERT (SELECT stock FROM public.product_variants WHERE id = c5) = 0,
      'S5c: the combo variant stock must stay 0';
    ASSERT (SELECT product_type FROM public.order_items WHERE order_id = v_order1) = 'decant_combo',
      'S5d: the order line must be snapshotted as decant_combo';
    ASSERT (SELECT (v_res->>'subtotal')::numeric) = 18000,
      format('S5e: the line must be priced from the database (2 x 9000), got %s', v_res->>'subtotal');

    SELECT count(*) INTO v_n FROM public.order_combo_deductions
     WHERE order_id = v_order1 AND combo_variant_id = c5
       AND ml_per_unit = 5 AND quantity = 2 AND ml_total = 10;
    ASSERT v_n = 3, format('S5f: expected one deduction row per perfume (3), got %s', v_n);

    SELECT count(*) INTO v_n FROM public.stock_movements
     WHERE reference_id = v_order1 AND reason = 'order_placed'
       AND product_id IN (p1, p2, p3) AND ml_delta = -10;
    ASSERT v_n = 3, format('S5g: expected 3 pool movements of -10 ml, got %s', v_n);

    -- S5h: P3 now holds 2 ml; another 5 ml combo must fail as a whole.
    v_payload := pg_temp.web_payload(v_email, jsonb_build_array(pg_temp.line(c5, 1)));
    PERFORM pg_temp.act_as_guest();
    SET LOCAL ROLE anon;
    v_err := NULL;
    BEGIN
      PERFORM public.place_order(v_payload);
    EXCEPTION WHEN OTHERS THEN v_err := SQLERRM; END;
    RESET ROLE;
    ASSERT v_err LIKE '%Insufficient decant liquid%',
      format('S5h: a short pool must refuse the combo with the decant-liquid error, got %s', v_err);
    ASSERT pg_temp.pool(p1) = 90 AND pg_temp.pool(p2) = 90 AND pg_temp.pool(p3) = 2,
      'S5i: a refused combo must not move any pool';
    ASSERT (SELECT count(*) FROM public.orders WHERE customer_email = v_email) = 1,
      'S5j: a refused combo must not leave an order behind';

    -- S5k: a combo without perfumes cannot be sold.
    v_payload := pg_temp.web_payload(v_email, jsonb_build_array(pg_temp.line(e5, 1)));
    PERFORM pg_temp.act_as_guest();
    SET LOCAL ROLE anon;
    v_err := NULL;
    BEGIN
      PERFORM public.place_order(v_payload);
    EXCEPTION WHEN OTHERS THEN v_err := SQLERRM; END;
    RESET ROLE;
    ASSERT v_err LIKE '%Insufficient decant liquid%no perfumes configured%',
      format('S5k: an empty combo must be unsellable, got %s', v_err);

    -- S5l: mixed order -- a plain P1 decant AND a 10 ml combo that also pours P1.
    UPDATE public.products SET decant_stock_ml = 50 WHERE id = p3;
    v_payload := pg_temp.web_payload(v_email,
                   jsonb_build_array(pg_temp.line(p1_decant, 1), pg_temp.line(c10, 1)));
    PERFORM pg_temp.act_as_guest();
    SET LOCAL ROLE anon;
    v_res := public.place_order(v_payload);
    RESET ROLE;
    v_order2 := (v_res->>'order_id')::uuid;
    ASSERT pg_temp.pool(p1) = 75 AND pg_temp.pool(p2) = 80 AND pg_temp.pool(p3) = 40,
      format('S5l: expected P1=75 (5 plain + 10 combo), P2=80, P3=40, got P1=%s P2=%s P3=%s',
             pg_temp.pool(p1), pg_temp.pool(p2), pg_temp.pool(p3));

    -- ══ S6. Cancellation ═══════════════════════════════════════════════════
    -- S6a: edit the combo AFTER order 1 (drop P2), then cancel order 1. The
    --      refund must follow what order 1 took, not the current list.
    PERFORM pg_temp.act_as(v_admin);
    PERFORM public.admin_set_combo_items(c, ARRAY[p1, p3]);

    PERFORM pg_temp.act_as_guest();   -- service-role style call: auth.uid() NULL
    v_res := public.restore_variant_stock(v_order1);
    ASSERT (v_res->>'restored')::boolean AND (v_res->>'items_restored')::int = 1,
      format('S6a: the combo line must be restored, got %s', v_res);
    ASSERT pg_temp.pool(p1) = 85 AND pg_temp.pool(p2) = 90 AND pg_temp.pool(p3) = 50,
      format('S6b: each pool order 1 drew from must get 10 ml back (P2 too), got P1=%s P2=%s P3=%s',
             pg_temp.pool(p1), pg_temp.pool(p2), pg_temp.pool(p3));
    ASSERT (SELECT stock FROM public.product_variants WHERE id = c5) = 0,
      'S6c: cancelling must never put stock on the combo variant';

    -- S6d: idempotent.
    v_res := public.restore_variant_stock(v_order1);
    ASSERT v_res->>'reason' = 'already_restored', format('S6d: second restore must be a no-op, got %s', v_res);
    ASSERT pg_temp.pool(p1) = 85 AND pg_temp.pool(p2) = 90 AND pg_temp.pool(p3) = 50,
      'S6e: a second restore must not move any pool';

    -- S6f: mixed order -> P1 gets 5 (plain) + 10 (combo) back, exactly once.
    v_res := public.restore_variant_stock(v_order2);
    ASSERT (v_res->>'items_restored')::int = 2 AND (v_res->>'items_skipped')::int = 0,
      format('S6f: both lines of the mixed order must be restored, got %s', v_res);
    ASSERT pg_temp.pool(p1) = 100 AND pg_temp.pool(p2) = 100 AND pg_temp.pool(p3) = 60,
      format('S6g: expected P1=100 P2=100 P3=60 after both refunds, got P1=%s P2=%s P3=%s',
             pg_temp.pool(p1), pg_temp.pool(p2), pg_temp.pool(p3));

    -- S6h: a customer cannot trigger a restore.
    PERFORM pg_temp.act_as(v_cust);
    v_err := pg_temp.try(format('SELECT public.restore_variant_stock(%L::uuid)', v_order2));
    ASSERT v_err LIKE '%Insufficient privilege%', format('S6h: customer restore must be refused, got %s', v_err);
  END IF;

  -- ══ S7. Manual admin order (live place_admin_order) ═════════════════════
  IF to_regprocedure('public.place_admin_order(jsonb)') IS NULL THEN
    RAISE NOTICE 'SKIP S7: place_admin_order(jsonb) not deployed in this project';
  ELSE
    PERFORM pg_temp.act_as(v_admin);
    PERFORM public.admin_set_combo_items(c, ARRAY[p1, p2, p3]);
    UPDATE public.products SET decant_stock_ml = 100 WHERE id IN (p1, p2, p3);
    v_res := NULL; v_err := NULL;
    BEGIN
      v_res := public.place_admin_order(jsonb_build_object(
        'customer', jsonb_build_object('name', 'Combo Test Admin', 'phone', '88888888'),
        'shipping_method', 'pickup',
        'shipping', jsonb_build_object('address', 'Retiro en tienda', 'canton_code', '101',
                                       'canton_name', 'San Jose', 'province_name', 'San Jose'),
        'items', jsonb_build_array(pg_temp.line(c10, 1))));
    EXCEPTION WHEN OTHERS THEN v_err := SQLERRM; END;

    IF v_res IS NULL AND v_err NOT LIKE 'Insufficient%' THEN
      RAISE NOTICE 'SKIP S7: the manual order failed for a non-stock reason (%)', v_err;
    ELSE
      ASSERT v_res IS NOT NULL, format('S7a: an admin order must sell a combo, got %s', v_err);
      ASSERT pg_temp.pool(p1) = 90 AND pg_temp.pool(p2) = 90 AND pg_temp.pool(p3) = 90,
        format('S7b: each pool must drop by 10 ml, got P1=%s P2=%s P3=%s',
               pg_temp.pool(p1), pg_temp.pool(p2), pg_temp.pool(p3));
      SELECT count(*) INTO v_n FROM public.order_combo_deductions
       WHERE order_id = (v_res->>'order_id')::uuid;
      ASSERT v_n = 3, format('S7c: expected 3 deduction rows, got %s', v_n);
    END IF;
  END IF;

  -- ══ S8. The primitives are not an API ════════════════════════════════════
  FOREACH v_err IN ARRAY ARRAY[
    'public.decrease_variant_stock(uuid,integer,uuid)',
    'public.decrease_combo_pools(uuid,integer,uuid)',
    'public.decrease_decant_pool(uuid,numeric,uuid)',
    'public.increase_decant_pool(uuid,numeric,uuid,public.stock_movement_reason)'
  ]
  LOOP
    ASSERT NOT has_function_privilege('anon', v_err, 'EXECUTE'),
      format('S8a: anon must not execute %s', v_err);
    ASSERT NOT has_function_privilege('authenticated', v_err, 'EXECUTE'),
      format('S8b: authenticated must not execute %s', v_err);
  END LOOP;
  ASSERT NOT has_function_privilege('anon', 'public.restore_variant_stock(uuid)', 'EXECUTE'),
    'S8c: anon must not execute restore_variant_stock';

  -- S8d: a real anon call is refused before the body runs.
  PERFORM pg_temp.act_as_guest();
  SET LOCAL ROLE anon;
  v_err := NULL;
  BEGIN
    PERFORM public.decrease_variant_stock(c5, 1, gen_random_uuid());
  EXCEPTION WHEN OTHERS THEN v_err := SQLSTATE; END;
  RESET ROLE;
  ASSERT v_err = '42501', format('S8d: anon call must get permission denied, got %s', v_err);
END $$;

RESET ROLE;
SELECT 'ALL DECANT COMBO TESTS PASSED' AS result;

ROLLBACK;
