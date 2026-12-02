-- ============================================================================
-- DB-LEVEL TEST SUITE -- supplier inventory integration
-- (migrations 20261130000100 .. 20261130000400, 20261201000100)
-- ============================================================================
-- HOW TO RUN
--   Paste this whole file into the Supabase SQL Editor of the TESTING project
--   and run it AFTER applying the four 20261130 migrations and
--   20261201000100_supplier_sync_authoritative.sql, in order.
--
--   Everything happens inside BEGIN ... ROLLBACK: the database is left
--   unchanged whether the suite passes or fails. It works on a private test
--   supplier ('zz_suite') and its own brand / products / users / orders, so the
--   real Eclipse row and real data are never read or changed.
--
--   PASS  -> the final SELECT prints "ALL SUPPLIER INVENTORY TESTS PASSED".
--   FAIL  -> the script aborts with `assertion failed` naming the test.
--
-- HOW THE CALLER IS FAKED
--   Same technique as the other suites: request.jwt.claims for auth.uid(), and
--   SET LOCAL ROLE anon|authenticated where GRANTs must really be exercised.
--
-- WHAT IS COVERED
--   S1  privileges: supplier tables and internals are not reachable through the
--       API; get_supplier_offers is the only public read and returns 4 columns
--   S2  lease: one running run; an expired lease frees itself; cooldowns
--   S3  a valid snapshot is applied atomically, stock untouched
--   S4  quarantine: duplicates, shrink, empty, invalid rows, mass zero on
--       mapped products - the last good catalog is preserved every time
--   S5  failures / auth pause / block pause / dry run never touch the catalog
--   S6  mappings: admin only, size must match, bottles only, one per side
--   S7  sellable units: buffer, caps, kill switch, shadow, stale, unlisted,
--       selling disabled, margin rule, unknown cost
--   S8  checkout (live place_order): supplier-only lines reserve, never touch
--       stock; the last unit cannot be sold twice; a failed line rolls back the
--       whole order
--   S9  mixed line: physical first, then supplier; cap enforced atomically
--   S10 restore_variant_stock: physical units only, supplier units released,
--       idempotent - NO PHANTOM STOCK
--   S11 lifecycle trigger: paid -> confirmed, fulfilled, denied -> released /
--       cancelled, refunded -> released; fulfilled units stop counting once a
--       newer snapshot is fetched
--   S12 abandoned-order sweep releases supplier units, stock unchanged
--   S13 the physical/supplier split of an order line is immutable
--   S14 decant regression: pool taken and refunded exactly as before
--   S15 products missing from a snapshot stop selling; relisting restores
--   S16 an order line can never be supplier-backed for a decant
--   S17 the sync's verdict for linked bottles: 'available' / 'out' rows only
--       when the sync can actually say so (else no row: the manual flag stays)
--   S18 checkout-started syncs: refresh targets, 'not_selling', 'fresh',
--       rate limit, lease, pause; the manual cooldown is not consumed
-- ============================================================================

BEGIN;

-- ── helpers (temp functions: they vanish with the session) ──────────────────
CREATE OR REPLACE FUNCTION pg_temp.act_as(p_user UUID) RETURNS VOID
LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', p_user::text, 'role', 'authenticated')::text, true);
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

-- One supplier catalog row as the app sends it.
CREATE OR REPLACE FUNCTION pg_temp.item(
  p_ext TEXT, p_qty INT, p_cost NUMERIC DEFAULT 40000, p_ml NUMERIC DEFAULT 100
) RETURNS JSONB
LANGUAGE sql AS $f$
  SELECT jsonb_strip_nulls(jsonb_build_object(
    'external_id', p_ext, 'name', 'Suite ' || p_ext, 'brand', 'Suite Brand',
    'presentation', CASE WHEN p_ml IS NULL THEN 'Set' ELSE p_ml || 'ml' END,
    'size_ml', p_ml, 'cost_price', p_cost, 'reported_qty', p_qty))
$f$;

CREATE OR REPLACE FUNCTION pg_temp.order_payload(p_items JSONB) RETURNS JSONB
LANGUAGE sql AS $f$
  SELECT jsonb_build_object(
    'customer', jsonb_build_object('name', 'Suite Buyer', 'email', 'suite.buyer@example.com', 'phone', '8888-8888'),
    'shipping', jsonb_build_object('address', 'Calle 1', 'canton_code', '101', 'canton_name', 'San Jose',
                                   'province_name', 'San Jose', 'district', 'Carmen'),
    'items', p_items)
$f$;

CREATE OR REPLACE FUNCTION pg_temp.line(p_variant UUID, p_qty INT) RETURNS JSONB
LANGUAGE sql AS $f$ SELECT jsonb_build_object('variant_id', p_variant, 'quantity', p_qty) $f$;

-- Start a run on the suite supplier, ignoring cadence and cooldowns.
CREATE OR REPLACE FUNCTION pg_temp.begin_run(p_trigger TEXT DEFAULT 'cron') RETURNS UUID
LANGUAGE plpgsql AS $f$
DECLARE r JSONB;
BEGIN
  UPDATE public.suppliers SET last_attempt_at = NULL, last_manual_attempt_at = NULL WHERE code = 'zz_suite';
  r := public.begin_supplier_sync('zz_suite', p_trigger);
  ASSERT (r->>'started')::boolean, format('begin_run(%s) did not start: %s', p_trigger, r);
  RETURN (r->>'run_id')::uuid;
END $f$;

-- The sync's verdict for one variant, as ANON sees it: 'available' / 'out',
-- or NULL when get_supplier_offers returns no row for it.
CREATE OR REPLACE FUNCTION pg_temp.verdict(p_variant UUID) RETURNS TEXT
LANGUAGE plpgsql AS $f$
DECLARE v TEXT;
BEGIN
  SET LOCAL ROLE anon;
  SELECT supplier_state INTO v FROM public.get_supplier_offers(ARRAY[p_variant]);
  RESET ROLE;
  RETURN v;
END $f$;

-- Suppliers a cart needs refreshed before checkout (service role's view).
CREATE OR REPLACE FUNCTION pg_temp.targets(p_items JSONB) RETURNS TEXT
LANGUAGE sql AS $f$
  SELECT COALESCE(string_agg(supplier_code, ',' ORDER BY supplier_code), '')
    FROM public.supplier_checkout_refresh_targets(p_items)
$f$;

-- Sellable supplier units of one variant, as ANON sees them (0 = no row).
CREATE OR REPLACE FUNCTION pg_temp.offer(p_variant UUID) RETURNS INT
LANGUAGE plpgsql AS $f$
DECLARE v INT;
BEGIN
  SET LOCAL ROLE anon;
  SELECT sellable_units INTO v FROM public.get_supplier_offers(ARRAY[p_variant]);
  RESET ROLE;
  RETURN COALESCE(v, 0);
END $f$;

DO $$
DECLARE
  v_admin  UUID := gen_random_uuid();
  v_cust   UUID := gen_random_uuid();
  v_sup    UUID;
  v_brand  UUID;
  v_prod   UUID;
  vB       UUID;   -- full_size 100 ml, stock 0   -> mapped to E1
  vM       UUID;   -- full_size 200 ml, stock 1   -> mapped to E2 (mixed lines)
  vB2      UUID;   -- full_size 50 ml,  stock 0   -> unmapped
  vD       UUID;   -- decant 5 ml (pool 100 ml)
  v_run    UUID;
  r        JSONB;
  v_err    TEXT;
  v_n      INT;
  v_link   UUID;
  v_spE1   UUID;
  v_spE2   UUID;
  v_spE3   UUID;
  v_spE4   UUID;
  v_o1     UUID;
  v_o2     UUID;
  v_o3     UUID;
  v_o4     UUID;
  v_o5     UUID;
  v_alloc  UUID;
  v_orders BIGINT;
  v_moves  BIGINT;
  v_items  JSONB;
  v_i      INT;
  v_extra  UUID;
  vX       UUID;   -- full_size 75 ml, stock 0, hand-flagged Por encargo -> mapped to X1 (S17-S18)
  v_spX    UUID;
BEGIN
  PERFORM pg_temp.act_as_guest();

  -- ── seed ─────────────────────────────────────────────────────────────────
  PERFORM pg_temp.make_user(v_admin, 'suite.admin.' || left(v_admin::text, 8) || '@example.com');
  PERFORM pg_temp.make_user(v_cust,  'suite.cust.'  || left(v_cust::text, 8)  || '@example.com');
  UPDATE public.profiles SET role = 'admin' WHERE id = v_admin;

  INSERT INTO public.suppliers (code, name, is_enabled, sync_enabled, shadow_mode, purchasing_enabled,
                                min_catalog_rows, safety_buffer_units, max_units_per_product)
  VALUES ('zz_suite', 'Suite supplier', true, true, false, true, 3, 1, 2)
  RETURNING id INTO v_sup;

  INSERT INTO public.brands (name, slug) VALUES ('Suite Brand', 'suite-brand-' || left(gen_random_uuid()::text, 8))
  RETURNING id INTO v_brand;
  INSERT INTO public.products (name, slug, brand_id, gender, concentration, decant_stock_ml)
  VALUES ('Suite Perfume', 'suite-perfume-' || left(gen_random_uuid()::text, 8), v_brand, 'unisex', 'EDP', 100)
  RETURNING id INTO v_prod;
  INSERT INTO public.product_variants (product_id, product_type, size_ml, price, stock, sku)
  VALUES (v_prod, 'full_size', 100, 50000, 0, 'SUITE-B-' || left(gen_random_uuid()::text, 8)) RETURNING id INTO vB;
  INSERT INTO public.product_variants (product_id, product_type, size_ml, price, stock, sku)
  VALUES (v_prod, 'full_size', 200, 80000, 1, 'SUITE-M-' || left(gen_random_uuid()::text, 8)) RETURNING id INTO vM;
  INSERT INTO public.product_variants (product_id, product_type, size_ml, price, stock, sku)
  VALUES (v_prod, 'full_size', 50, 30000, 0, 'SUITE-B2-' || left(gen_random_uuid()::text, 8)) RETURNING id INTO vB2;
  INSERT INTO public.product_variants (product_id, product_type, size_ml, price, stock, sku)
  VALUES (v_prod, 'decant', 5, 3000, 0, 'SUITE-D-' || left(gen_random_uuid()::text, 8)) RETURNING id INTO vD;

  -- ── S1 privileges ────────────────────────────────────────────────────────
  ASSERT NOT has_table_privilege('anon', 'public.supplier_products', 'SELECT'), 'S1a anon reads supplier_products';
  ASSERT NOT has_table_privilege('anon', 'public.supplier_allocations', 'SELECT'), 'S1b anon reads allocations';
  ASSERT NOT has_table_privilege('authenticated', 'public.supplier_sessions', 'SELECT'), 'S1c authenticated reads sessions';
  ASSERT NOT has_table_privilege('authenticated', 'public.supplier_products', 'INSERT'), 'S1d authenticated inserts supplier_products';
  ASSERT NOT has_table_privilege('authenticated', 'public.supplier_product_links', 'INSERT'), 'S1e authenticated inserts links';
  ASSERT NOT has_function_privilege('anon', 'public.begin_supplier_sync(text,text,uuid)', 'EXECUTE'), 'S1f anon begin';
  ASSERT NOT has_function_privilege('authenticated', 'public.apply_supplier_snapshot(uuid,jsonb,jsonb)', 'EXECUTE'), 'S1g auth apply';
  ASSERT NOT has_function_privilege('authenticated', 'public.finish_supplier_sync(uuid,text,jsonb)', 'EXECUTE'), 'S1h auth finish';
  ASSERT NOT has_function_privilege('authenticated', 'public.reserve_supplier_units(uuid,integer,uuid,uuid,numeric)', 'EXECUTE'), 'S1i auth reserve';
  ASSERT NOT has_function_privilege('anon', 'public.supplier_variant_offer(uuid,numeric)', 'EXECUTE'), 'S1j anon offer internals';
  ASSERT NOT has_function_privilege('authenticated', 'public.release_supplier_allocations(uuid,text)', 'EXECUTE'), 'S1k auth release';
  ASSERT NOT has_function_privilege('anon', 'public.claim_supplier_alert(uuid,text,text,integer)', 'EXECUTE'), 'S1l anon alerts';
  ASSERT NOT has_function_privilege('anon', 'public.admin_confirm_supplier_mapping(uuid,uuid,integer,boolean)', 'EXECUTE'), 'S1m anon admin rpc';
  ASSERT has_function_privilege('anon', 'public.get_supplier_offers(uuid[])', 'EXECUTE'), 'S1n anon cannot read offers';
  SELECT COUNT(*) INTO v_n FROM information_schema.parameters
   WHERE specific_schema = 'public' AND specific_name LIKE 'get_supplier_offers%' AND parameter_mode = 'OUT';
  ASSERT v_n = 4, format('S1o get_supplier_offers must expose exactly 4 columns, has %s', v_n);

  -- A customer sees no supplier rows even with the table grant (RLS).
  INSERT INTO public.supplier_products (supplier_id, external_id, name, reported_qty)
  VALUES (v_sup, 'RLS-PROBE', 'probe', 7);
  PERFORM pg_temp.act_as(v_cust);
  SET LOCAL ROLE authenticated;
  SELECT COUNT(*) INTO v_n FROM public.supplier_products;
  RESET ROLE;
  ASSERT v_n = 0, 'S1p a customer can read supplier_products';
  PERFORM pg_temp.act_as(v_admin);
  SET LOCAL ROLE authenticated;
  SELECT COUNT(*) INTO v_n FROM public.supplier_products WHERE supplier_id = v_sup;
  RESET ROLE;
  ASSERT v_n = 1, 'S1q an admin cannot read supplier_products';
  PERFORM pg_temp.act_as_guest();
  DELETE FROM public.supplier_products WHERE external_id = 'RLS-PROBE' AND supplier_id = v_sup;

  -- ── S2 lease / cooldown ──────────────────────────────────────────────────
  UPDATE public.suppliers SET is_enabled = false WHERE id = v_sup;
  ASSERT public.begin_supplier_sync('zz_suite', 'cron')->>'reason' = 'disabled', 'S2a disabled supplier started';
  UPDATE public.suppliers SET is_enabled = true WHERE id = v_sup;

  v_run := pg_temp.begin_run('cron');
  UPDATE public.suppliers SET last_attempt_at = NULL, last_manual_attempt_at = NULL WHERE id = v_sup;
  ASSERT public.begin_supplier_sync('zz_suite', 'manual')->>'reason' = 'already_running', 'S2b second run started';

  -- An abandoned lease is expired by the next begin.
  UPDATE public.supplier_sync_runs SET lease_expires_at = now() - interval '1 minute' WHERE id = v_run;
  UPDATE public.suppliers SET last_attempt_at = NULL, last_manual_attempt_at = NULL WHERE id = v_sup;
  r := public.begin_supplier_sync('zz_suite', 'cron');
  ASSERT (r->>'started')::boolean, 'S2c expired lease still blocks';
  ASSERT (SELECT status = 'failed' AND error_code = 'lease_expired' FROM public.supplier_sync_runs WHERE id = v_run),
    'S2d expired run not closed';
  v_run := (r->>'run_id')::uuid;

  -- Cadence: a cron run right after an attempt is not due; manual is rate-limited.
  ASSERT public.finish_supplier_sync(v_run, 'failed', '{"error_code":"network"}')->>'recorded' = 'true', 'S2e finish';
  ASSERT public.begin_supplier_sync('zz_suite', 'cron')->>'reason' = 'not_due', 'S2f cadence ignored';
  ASSERT public.begin_supplier_sync('zz_suite', 'manual')->>'reason' = 'rate_limited', 'S2g manual cooldown ignored';

  -- ── S3 apply a valid snapshot ────────────────────────────────────────────
  v_run := pg_temp.begin_run('cron');
  r := public.apply_supplier_snapshot(v_run, jsonb_build_array(
         pg_temp.item('E1', 5, 40000, 100),
         pg_temp.item('E2', 10, 60000, 200),
         pg_temp.item('E3', 0, 20000, 100),
         pg_temp.item('E4', 3, NULL, NULL)),
       '{"rows_found":4,"parser_version":"suite"}');
  ASSERT (r->>'applied')::boolean, format('S3a valid snapshot not applied: %s', r);
  ASSERT (SELECT COUNT(*) FROM public.supplier_products WHERE supplier_id = v_sup AND is_listed) = 4, 'S3b rows';
  ASSERT (SELECT last_success_row_count = 4 AND last_success_fetched_at IS NOT NULL AND consecutive_failures = 0
            FROM public.suppliers WHERE id = v_sup), 'S3c supplier health not updated';
  ASSERT (SELECT status = 'succeeded' AND applied FROM public.supplier_sync_runs WHERE id = v_run), 'S3d run';
  ASSERT (SELECT COUNT(*) FROM public.supplier_stock_changes WHERE run_id = v_run AND change_type = 'added') = 4, 'S3e added';
  ASSERT (SELECT stock FROM public.product_variants WHERE id = vB) = 0, 'S3f supplier quantity touched stock';
  SELECT id INTO v_spE1 FROM public.supplier_products WHERE supplier_id = v_sup AND external_id = 'E1';
  SELECT id INTO v_spE2 FROM public.supplier_products WHERE supplier_id = v_sup AND external_id = 'E2';
  SELECT id INTO v_spE3 FROM public.supplier_products WHERE supplier_id = v_sup AND external_id = 'E3';
  SELECT id INTO v_spE4 FROM public.supplier_products WHERE supplier_id = v_sup AND external_id = 'E4';
  ASSERT (SELECT size_ml IS NULL AND cost_price IS NULL FROM public.supplier_products WHERE id = v_spE4), 'S3g nulls';

  -- ── S4 quarantine keeps the last good catalog ────────────────────────────
  v_run := pg_temp.begin_run('cron');
  r := public.apply_supplier_snapshot(v_run, jsonb_build_array(
         pg_temp.item('E1', 1), pg_temp.item('E1', 2), pg_temp.item('E2', 10), pg_temp.item('E3', 0)));
  ASSERT r->>'status' = 'quarantined' AND r->'reasons' ? 'duplicate_ids', format('S4a duplicates: %s', r);
  ASSERT (SELECT reported_qty FROM public.supplier_products WHERE id = v_spE1) = 5, 'S4b quarantine changed data';
  ASSERT EXISTS (SELECT 1 FROM public.supplier_sync_snapshots WHERE run_id = v_run), 'S4c snapshot not kept';
  ASSERT (SELECT consecutive_failures = 1 AND last_success_row_count = 4 FROM public.suppliers WHERE id = v_sup), 'S4d health';

  v_run := pg_temp.begin_run('cron');
  r := public.apply_supplier_snapshot(v_run, jsonb_build_array(
         pg_temp.item('E1', 5), pg_temp.item('E2', 10), pg_temp.item('E3', 0)));
  ASSERT r->>'status' = 'quarantined' AND r->'reasons' ? 'catalog_shrank', format('S4e shrink: %s', r);
  ASSERT (SELECT is_listed FROM public.supplier_products WHERE id = v_spE4), 'S4f shrink unlisted a product';

  v_run := pg_temp.begin_run('cron');
  r := public.apply_supplier_snapshot(v_run, '[]'::jsonb);
  ASSERT r->>'status' = 'quarantined' AND r->'reasons' ? 'empty_catalog', format('S4g empty: %s', r);
  ASSERT (SELECT COUNT(*) FROM public.supplier_products WHERE supplier_id = v_sup AND is_listed) = 4, 'S4h empty wiped';

  v_run := pg_temp.begin_run('cron');
  r := public.apply_supplier_snapshot(v_run, jsonb_build_array(
         pg_temp.item('E1', 5), pg_temp.item('E2', 10), pg_temp.item('E3', 0),
         jsonb_build_object('external_id', 'E4', 'name', 'Suite E4', 'reported_qty', '-1')));
  ASSERT r->>'status' = 'quarantined' AND r->'reasons' ? 'invalid_rows', format('S4i invalid: %s', r);

  -- A malformed payload aborts (and changes nothing); the run is then closed.
  v_run := pg_temp.begin_run('cron');
  v_err := pg_temp.try(format('SELECT public.apply_supplier_snapshot(%L, %L::jsonb)', v_run, '{"not":"an array"}'));
  ASSERT v_err LIKE '%must be a JSON array%', format('S4j non-array accepted: %s', v_err);
  ASSERT (public.finish_supplier_sync(v_run, 'failed', '{"error_code":"parse_error"}')->>'recorded')::boolean, 'S4k';
  ASSERT (SELECT reported_qty FROM public.supplier_products WHERE id = v_spE1) = 5, 'S4l catalog changed';

  -- ── S5 failures, pauses, dry run ─────────────────────────────────────────
  v_run := pg_temp.begin_run('cron');
  r := public.finish_supplier_sync(v_run, 'failed', '{"error_code":"auth_failed"}');
  ASSERT (r->>'auth_failure_count')::int = 1 AND r->>'paused_reason' IS NULL, format('S5a %s', r);
  ASSERT public.finish_supplier_sync(v_run, 'failed', '{}')->>'recorded' = 'false', 'S5b finish not idempotent';
  v_run := pg_temp.begin_run('cron');
  r := public.finish_supplier_sync(v_run, 'failed', '{"error_code":"auth_failed"}');
  ASSERT r->>'paused_reason' = 'auth_failed', format('S5c auth pause: %s', r);
  UPDATE public.suppliers SET last_attempt_at = NULL, last_manual_attempt_at = NULL WHERE id = v_sup;
  ASSERT public.begin_supplier_sync('zz_suite', 'dry_run')->>'reason' = 'paused', 'S5d paused supplier contacted';

  PERFORM pg_temp.act_as(v_cust);
  v_err := pg_temp.try(format('SELECT public.admin_resume_supplier_sync(%L)', v_sup));
  ASSERT v_err LIKE '42501%', format('S5e customer resumed: %s', v_err);
  PERFORM pg_temp.act_as(v_admin);
  ASSERT public.admin_resume_supplier_sync(v_sup), 'S5f admin resume';
  PERFORM pg_temp.act_as_guest();
  ASSERT (SELECT sync_paused_reason IS NULL AND auth_failure_count = 0 FROM public.suppliers WHERE id = v_sup), 'S5g';

  v_run := pg_temp.begin_run('cron');
  r := public.finish_supplier_sync(v_run, 'blocked', '{"error_code":"challenge","http_status":403}');
  ASSERT r->>'paused_reason' = 'blocked', format('S5h block pause: %s', r);
  PERFORM pg_temp.act_as(v_admin);
  PERFORM public.admin_resume_supplier_sync(v_sup);
  PERFORM pg_temp.act_as_guest();

  UPDATE public.suppliers SET sync_enabled = false WHERE id = v_sup;
  v_run := pg_temp.begin_run('dry_run');     -- a dry run works while sync is off
  v_err := pg_temp.try(format('SELECT public.apply_supplier_snapshot(%L, %L::jsonb)', v_run,
                              jsonb_build_array(pg_temp.item('E1', 99))));
  ASSERT v_err LIKE '%never applied%', format('S5i dry run applied: %s', v_err);
  SELECT consecutive_failures INTO v_n FROM public.suppliers WHERE id = v_sup;
  r := public.finish_supplier_sync(v_run, 'dry_run', '{"auth_ok":true,"rows_found":4,"summary":{"rows":4}}');
  ASSERT (r->>'consecutive_failures')::int = v_n, 'S5j dry run counted as failure';
  ASSERT (SELECT status = 'dry_run' AND summary->>'rows' = '4' FROM public.supplier_sync_runs WHERE id = v_run), 'S5k';
  UPDATE public.suppliers SET sync_enabled = true WHERE id = v_sup;
  ASSERT (SELECT reported_qty FROM public.supplier_products WHERE id = v_spE1) = 5, 'S5l failures changed the catalog';

  -- Restore a clean "last success" (fresh) for the selling tests.
  v_run := pg_temp.begin_run('cron');
  r := public.apply_supplier_snapshot(v_run, jsonb_build_array(
         pg_temp.item('E1', 5, 40000, 100), pg_temp.item('E2', 10, 60000, 200),
         pg_temp.item('E3', 0, 20000, 100), pg_temp.item('E4', 3, NULL, NULL)));
  ASSERT (r->>'applied')::boolean, format('S5m re-apply: %s', r);

  -- ── S6 mappings ──────────────────────────────────────────────────────────
  PERFORM pg_temp.act_as(v_cust);
  v_err := pg_temp.try(format('SELECT public.admin_confirm_supplier_mapping(%L, %L)', v_spE1, vB));
  ASSERT v_err LIKE '42501%', format('S6a customer mapped: %s', v_err);
  SET LOCAL ROLE authenticated;
  v_err := pg_temp.try(format('INSERT INTO public.supplier_product_links (supplier_id, supplier_product_id, variant_id) VALUES (%L, %L, %L)', v_sup, v_spE1, vB));
  RESET ROLE;
  ASSERT v_err LIKE '42501%', format('S6b direct link insert allowed: %s', v_err);

  PERFORM pg_temp.act_as(v_admin);
  v_link := public.admin_confirm_supplier_mapping(v_spE1, vB);
  ASSERT v_link IS NOT NULL, 'S6c mapping';
  v_err := pg_temp.try(format('SELECT public.admin_confirm_supplier_mapping(%L, %L)', v_spE2, vB2));
  ASSERT v_err LIKE '%size mismatch%', format('S6d size mismatch accepted: %s', v_err);
  v_err := pg_temp.try(format('SELECT public.admin_confirm_supplier_mapping(%L, %L)', v_spE3, vD));
  ASSERT v_err LIKE '%only bottles%', format('S6e decant mapped: %s', v_err);
  v_err := pg_temp.try(format('SELECT public.admin_confirm_supplier_mapping(%L, %L)', v_spE3, vB));
  ASSERT v_err LIKE '%already mapped%', format('S6f variant mapped twice: %s', v_err);
  v_err := pg_temp.try(format('SELECT public.admin_confirm_supplier_mapping(%L, %L)', v_spE4, vB2));
  ASSERT v_err LIKE '%size is unknown%', format('S6g unknown size accepted silently: %s', v_err);
  v_extra := public.admin_confirm_supplier_mapping(v_spE4, vB2, NULL, true);
  ASSERT public.admin_remove_supplier_mapping(v_extra), 'S6h remove';
  ASSERT (SELECT removed_at IS NOT NULL FROM public.supplier_product_links WHERE id = v_extra), 'S6i soft delete';
  ASSERT public.admin_confirm_supplier_mapping(v_spE1, vB) = v_link, 'S6j re-confirm not idempotent';
  PERFORM public.admin_confirm_supplier_mapping(v_spE2, vM);
  PERFORM pg_temp.act_as_guest();
  -- A guard runs for every writer, not only the RPC.
  v_err := pg_temp.try(format('INSERT INTO public.supplier_product_links (supplier_id, supplier_product_id, variant_id) VALUES (%L, %L, %L)', v_sup, v_spE3, vD));
  ASSERT v_err LIKE '%only bottles and sets%', format('S6k guard missing: %s', v_err);

  -- ── S7 sellable units ────────────────────────────────────────────────────
  ASSERT pg_temp.offer(vB) = 2, format('S7a 5 - 0 - 1 capped at 2, got %s', pg_temp.offer(vB));
  ASSERT pg_temp.offer(vM) = 2, 'S7b E2';
  ASSERT pg_temp.offer(vB2) = 0, 'S7c unmapped variant offered';

  PERFORM pg_temp.act_as(v_admin);
  PERFORM public.admin_update_supplier_mapping(v_link, true, 1);
  ASSERT pg_temp.offer(vB) = 1, 'S7d per-product cap ignored';
  PERFORM public.admin_update_supplier_mapping(v_link, true, NULL, true);
  PERFORM public.admin_update_supplier_settings(v_sup, '{"safety_buffer_units": 4}');
  ASSERT pg_temp.offer(vB) = 1, 'S7e buffer ignored';
  PERFORM public.admin_update_supplier_settings(v_sup, '{"safety_buffer_units": 1, "purchasing_enabled": false}');
  ASSERT pg_temp.offer(vB) = 0, 'S7f kill switch ignored';
  PERFORM public.admin_update_supplier_settings(v_sup, '{"purchasing_enabled": true, "shadow_mode": true}');
  ASSERT pg_temp.offer(vB) = 0, 'S7g shadow mode sells';
  PERFORM public.admin_update_supplier_settings(v_sup, '{"shadow_mode": false, "is_enabled": false}');
  ASSERT pg_temp.offer(vB) = 0, 'S7h disabled supplier sells';
  PERFORM public.admin_update_supplier_settings(v_sup, '{"is_enabled": true}');
  v_err := pg_temp.try(format('SELECT public.admin_update_supplier_settings(%L, %L::jsonb)', v_sup, '{"safety_bufer_units": 1}'));
  ASSERT v_err LIKE '%unknown setting%', format('S7i typo accepted: %s', v_err);
  v_err := pg_temp.try(format('SELECT public.admin_update_supplier_settings(%L, %L::jsonb)', v_sup, '{"max_units_per_product": 999}'));
  ASSERT v_err LIKE '23514%', format('S7j out-of-range accepted: %s', v_err);
  PERFORM public.admin_update_supplier_mapping(v_link, false);
  ASSERT pg_temp.offer(vB) = 0, 'S7k selling disabled ignored';
  PERFORM public.admin_update_supplier_mapping(v_link, true);
  PERFORM public.admin_update_supplier_settings(v_sup, '{"min_margin_pct": 30}');
  ASSERT pg_temp.offer(vB) = 0, 'S7l margin 50000 < 40000*1.3 sells';
  PERFORM public.admin_update_supplier_settings(v_sup, '{"min_margin_pct": 20}');
  ASSERT pg_temp.offer(vB) = 2, 'S7m margin 50000 >= 48000 blocked';
  PERFORM pg_temp.act_as_guest();
  UPDATE public.supplier_products SET cost_price = NULL WHERE id = v_spE1;
  ASSERT pg_temp.offer(vB) = 0, 'S7n unknown cost sold with margin rule on';
  UPDATE public.supplier_products SET cost_price = 40000 WHERE id = v_spE1;
  UPDATE public.suppliers SET min_margin_pct = NULL WHERE id = v_sup;

  UPDATE public.suppliers SET last_success_fetched_at = now() - interval '3 hours' WHERE id = v_sup;
  ASSERT pg_temp.offer(vB) = 0, 'S7o stale snapshot sells';
  UPDATE public.suppliers SET last_success_fetched_at = now() WHERE id = v_sup;
  ASSERT pg_temp.offer(vB) = 2, 'S7p fresh again';

  -- ── S8 checkout: supplier-only lines ─────────────────────────────────────
  SELECT COUNT(*) INTO v_moves FROM public.stock_movements WHERE variant_id = vB;
  r := public.place_order(pg_temp.order_payload(jsonb_build_array(pg_temp.line(vB, 2))));
  v_o1 := (r->>'order_id')::uuid;
  ASSERT (SELECT supplier_quantity = 2 AND physical_quantity = 0 FROM public.order_items WHERE order_id = v_o1),
    'S8a split not recorded';
  ASSERT (SELECT status = 'reserved' AND quantity = 2 AND variant_id = vB AND unit_price = 50000
            FROM public.supplier_allocations WHERE order_id = v_o1), 'S8b allocation';
  ASSERT (SELECT stock FROM public.product_variants WHERE id = vB) = 0, 'S8c stock touched';
  ASSERT (SELECT COUNT(*) FROM public.stock_movements WHERE variant_id = vB) = v_moves, 'S8d stock movement written';
  ASSERT pg_temp.offer(vB) = 2, 'S8e 5 - 2 - 1 = 2';

  r := public.place_order(pg_temp.order_payload(jsonb_build_array(pg_temp.line(vB, 2))));
  v_o2 := (r->>'order_id')::uuid;
  ASSERT pg_temp.offer(vB) = 0, 'S8f 5 - 4 - 1 = 0';

  SELECT COUNT(*) INTO v_orders FROM public.orders;
  v_err := pg_temp.try(format('SELECT public.place_order(%L::jsonb)',
             pg_temp.order_payload(jsonb_build_array(pg_temp.line(vM, 1), pg_temp.line(vB, 1)))));
  ASSERT v_err LIKE '%Insufficient stock%', format('S8g last unit sold twice: %s', v_err);
  ASSERT (SELECT COUNT(*) FROM public.orders) = v_orders, 'S8h failed order left a row';
  ASSERT (SELECT stock FROM public.product_variants WHERE id = vM) = 1, 'S8i failed order kept the physical unit';

  -- ── S9 mixed line: physical first, then supplier ─────────────────────────
  v_err := pg_temp.try(format('SELECT public.place_order(%L::jsonb)',
             pg_temp.order_payload(jsonb_build_array(pg_temp.line(vM, 4)))));
  ASSERT v_err LIKE '%Insufficient stock%', format('S9a 1 physical + 3 supplier > cap 2 accepted: %s', v_err);
  ASSERT (SELECT stock FROM public.product_variants WHERE id = vM) = 1, 'S9b rollback lost the physical unit';
  r := public.place_order(pg_temp.order_payload(jsonb_build_array(pg_temp.line(vM, 3))));
  v_o3 := (r->>'order_id')::uuid;
  ASSERT (SELECT supplier_quantity = 2 AND physical_quantity = 1 FROM public.order_items WHERE order_id = v_o3),
    'S9c mixed split';
  ASSERT (SELECT stock FROM public.product_variants WHERE id = vM) = 0, 'S9d physical unit not taken';
  ASSERT (SELECT delta FROM public.stock_movements WHERE reference_id = v_o3 AND reason = 'order_placed') = -1,
    'S9e movement must be -1 (physical only)';

  -- ── S10 restore: NO PHANTOM STOCK ────────────────────────────────────────
  r := public.restore_variant_stock(v_o3);
  ASSERT (r->>'restored')::boolean, format('S10a %s', r);
  ASSERT (SELECT stock FROM public.product_variants WHERE id = vM) = 1, 'S10b PHANTOM STOCK: mixed cancel restored supplier units';
  ASSERT (SELECT status = 'released' AND released_at IS NOT NULL FROM public.supplier_allocations WHERE order_id = v_o3),
    'S10c allocation not released';
  r := public.restore_variant_stock(v_o3);
  ASSERT r->>'reason' = 'already_restored', 'S10d not idempotent';
  ASSERT (SELECT stock FROM public.product_variants WHERE id = vM) = 1, 'S10e second restore changed stock';

  r := public.restore_variant_stock(v_o1);
  ASSERT (SELECT stock FROM public.product_variants WHERE id = vB) = 0, 'S10f PHANTOM STOCK: supplier-only cancel added stock';
  ASSERT (SELECT status FROM public.supplier_allocations WHERE order_id = v_o1) = 'released', 'S10g';
  SELECT COUNT(*) INTO v_moves FROM public.stock_movements WHERE variant_id = vB;
  PERFORM public.restore_variant_stock(v_o1);
  PERFORM public.restore_variant_stock(v_o1);
  ASSERT (SELECT stock FROM public.product_variants WHERE id = vB) = 0, 'S10h repeated restore added stock';
  ASSERT (SELECT COUNT(*) FROM public.stock_movements WHERE variant_id = vB) = v_moves, 'S10i repeated restore logged movements';
  ASSERT pg_temp.offer(vB) = 2, 'S10j released units not sellable again (5 - 2 - 1)';

  -- ── S11 lifecycle trigger ────────────────────────────────────────────────
  UPDATE public.orders SET payment_status = 'paid', paid_at = now() WHERE id = v_o2;
  ASSERT (SELECT status = 'confirmed' AND confirmed_at IS NOT NULL FROM public.supplier_allocations WHERE order_id = v_o2),
    'S11a paid did not confirm';
  SELECT id INTO v_alloc FROM public.supplier_allocations WHERE order_id = v_o2;

  PERFORM pg_temp.act_as(v_cust);
  v_err := pg_temp.try(format('SELECT public.admin_mark_supplier_allocation_fulfilled(%L)', v_alloc));
  ASSERT v_err LIKE '42501%', format('S11b customer fulfilled: %s', v_err);
  PERFORM pg_temp.act_as(v_admin);
  ASSERT public.admin_mark_supplier_allocation_fulfilled(v_alloc), 'S11c fulfil';
  PERFORM pg_temp.act_as_guest();

  -- Fulfilled AFTER the last fetch: still counted (the supplier's number is old).
  UPDATE public.suppliers SET max_units_per_product = 10, last_success_fetched_at = now() - interval '5 minutes'
   WHERE id = v_sup;
  ASSERT pg_temp.offer(vB) = 2, format('S11d 5 - 2 - 1 expected 2, got %s', pg_temp.offer(vB));
  -- A newer snapshot (fetched at/after the purchase) reflects it: 4 - 0 - 1.
  v_run := pg_temp.begin_run('cron');
  r := public.apply_supplier_snapshot(v_run, jsonb_build_array(
         pg_temp.item('E1', 4, 40000, 100), pg_temp.item('E2', 10, 60000, 200),
         pg_temp.item('E3', 0, 20000, 100), pg_temp.item('E4', 3, NULL, NULL)));
  ASSERT (r->>'applied')::boolean, format('S11e %s', r);
  ASSERT pg_temp.offer(vB) = 3, format('S11f fulfilled unit double-counted, got %s', pg_temp.offer(vB));
  UPDATE public.suppliers SET max_units_per_product = 2 WHERE id = v_sup;

  -- Denied after the supplier purchase -> cancelled (a human decides), no stock.
  UPDATE public.orders SET order_status = 'denied' WHERE id = v_o2;
  ASSERT (SELECT status = 'cancelled' AND cancelled_at IS NOT NULL FROM public.supplier_allocations WHERE id = v_alloc),
    'S11g fulfilled+denied not cancelled';
  ASSERT (SELECT stock FROM public.product_variants WHERE id = vB) = 0, 'S11h cancellation added stock';

  -- Denied without calling restore (safety-net trigger) -> released.
  r := public.place_order(pg_temp.order_payload(jsonb_build_array(pg_temp.line(vB, 1))));
  v_o4 := (r->>'order_id')::uuid;
  UPDATE public.orders SET order_status = 'denied' WHERE id = v_o4;
  ASSERT (SELECT status FROM public.supplier_allocations WHERE order_id = v_o4) = 'released', 'S11i trigger did not release';

  -- Refunded -> released.
  r := public.place_order(pg_temp.order_payload(jsonb_build_array(pg_temp.line(vB, 1))));
  v_o4 := (r->>'order_id')::uuid;
  UPDATE public.orders SET payment_status = 'refunded' WHERE id = v_o4;
  ASSERT (SELECT status FROM public.supplier_allocations WHERE order_id = v_o4) = 'released', 'S11j refund did not release';

  -- Fulfilling a denied order's allocation is refused.
  PERFORM pg_temp.act_as(v_admin);
  v_err := pg_temp.try(format('SELECT public.admin_mark_supplier_allocation_fulfilled(%L)',
             (SELECT id FROM public.supplier_allocations WHERE order_id = v_o4)));
  ASSERT v_err IS NOT NULL, 'S11k released allocation fulfilled';
  PERFORM pg_temp.act_as_guest();

  -- ── S12 abandoned-order sweep ────────────────────────────────────────────
  IF to_regprocedure('public.sweep_abandoned_orders()') IS NOT NULL THEN
    r := public.place_order(pg_temp.order_payload(jsonb_build_array(pg_temp.line(vB, 1))));
    v_o5 := (r->>'order_id')::uuid;
    UPDATE public.orders SET payment_provider = 'onvo', created_at = now() - interval '2 hours' WHERE id = v_o5;
    PERFORM public.sweep_abandoned_orders();
    ASSERT (SELECT order_status FROM public.orders WHERE id = v_o5) = 'denied', 'S12a sweep did not deny';
    ASSERT (SELECT status FROM public.supplier_allocations WHERE order_id = v_o5) = 'released', 'S12b sweep did not release';
    ASSERT (SELECT stock FROM public.product_variants WHERE id = vB) = 0, 'S12c PHANTOM STOCK from the sweep';
  ELSE
    RAISE NOTICE 'SKIP S12: sweep_abandoned_orders() not found';
  END IF;

  -- ── S13 the split is immutable ───────────────────────────────────────────
  v_err := pg_temp.try(format('UPDATE public.order_items SET supplier_quantity = 0 WHERE order_id = %L', v_o1));
  ASSERT v_err LIKE '%cannot be changed%', format('S13a split edited: %s', v_err);
  v_err := pg_temp.try(format('UPDATE public.order_items SET quantity = quantity + 1 WHERE order_id = %L', v_o1));
  ASSERT v_err LIKE '%cannot be changed%', format('S13b supplier line quantity edited: %s', v_err);

  -- ── S14 decant regression ────────────────────────────────────────────────
  r := public.place_order(pg_temp.order_payload(jsonb_build_array(pg_temp.line(vD, 2))));
  ASSERT (SELECT decant_stock_ml FROM public.products WHERE id = v_prod) = 90, 'S14a pool not taken';
  ASSERT (SELECT supplier_quantity = 0 AND physical_quantity = 2 FROM public.order_items
           WHERE order_id = (r->>'order_id')::uuid), 'S14b decant split';
  PERFORM public.restore_variant_stock((r->>'order_id')::uuid);
  ASSERT (SELECT decant_stock_ml FROM public.products WHERE id = v_prod) = 100, 'S14c pool not refunded';
  ASSERT (SELECT stock FROM public.product_variants WHERE id = vD) = 0, 'S14d decant stock touched';

  -- ── S15 missing -> unlisted -> not sellable; relisting ───────────────────
  UPDATE public.suppliers SET max_catalog_drop_pct = 50 WHERE id = v_sup;
  v_run := pg_temp.begin_run('cron');
  r := public.apply_supplier_snapshot(v_run, jsonb_build_array(
         pg_temp.item('E2', 10, 60000, 200), pg_temp.item('E3', 0, 20000, 100), pg_temp.item('E4', 3, NULL, NULL)));
  ASSERT (r->>'applied')::boolean AND (r->>'products_missing')::int = 1, format('S15a %s', r);
  ASSERT (SELECT NOT is_listed AND missing_runs = 1 FROM public.supplier_products WHERE id = v_spE1), 'S15b';
  ASSERT pg_temp.offer(vB) = 0, 'S15c unlisted product still sells';
  v_run := pg_temp.begin_run('cron');
  r := public.apply_supplier_snapshot(v_run, jsonb_build_array(
         pg_temp.item('E1', 6, 40000, 100), pg_temp.item('E2', 10, 60000, 200),
         pg_temp.item('E3', 0, 20000, 100), pg_temp.item('E4', 3, NULL, NULL)));
  ASSERT (r->>'products_relisted')::int = 1, format('S15d %s', r);
  ASSERT pg_temp.offer(vB) = 2, 'S15e relisted product not sellable';

  -- Mass zero on >= 5 mapped products is quarantined.
  v_items := jsonb_build_array(pg_temp.item('E1', 6, 40000, 100), pg_temp.item('E2', 10, 60000, 200),
                               pg_temp.item('E3', 0, 20000, 100), pg_temp.item('E4', 3, NULL, NULL));
  FOR v_i IN 1..5 LOOP
    v_items := v_items || pg_temp.item('Z' || v_i, 5, 1000, 30 + v_i);
  END LOOP;
  v_run := pg_temp.begin_run('cron');
  UPDATE public.suppliers SET max_catalog_growth_pct = 500 WHERE id = v_sup;
  r := public.apply_supplier_snapshot(v_run, v_items);
  ASSERT (r->>'applied')::boolean, format('S15f %s', r);
  PERFORM pg_temp.act_as(v_admin);
  FOR v_i IN 1..5 LOOP
    INSERT INTO public.product_variants (product_id, product_type, size_ml, price, stock, sku)
    VALUES (v_prod, 'full_size', 30 + v_i, 20000, 0, 'SUITE-Z' || v_i || '-' || left(gen_random_uuid()::text, 6))
    RETURNING id INTO v_extra;
    PERFORM public.admin_confirm_supplier_mapping(
      (SELECT id FROM public.supplier_products WHERE supplier_id = v_sup AND external_id = 'Z' || v_i), v_extra);
  END LOOP;
  PERFORM pg_temp.act_as_guest();
  v_items := jsonb_build_array(pg_temp.item('E1', 0, 40000, 100), pg_temp.item('E2', 0, 60000, 200),
                               pg_temp.item('E3', 0, 20000, 100), pg_temp.item('E4', 3, NULL, NULL));
  FOR v_i IN 1..5 LOOP
    v_items := v_items || pg_temp.item('Z' || v_i, 0, 1000, 30 + v_i);
  END LOOP;
  v_run := pg_temp.begin_run('cron');
  r := public.apply_supplier_snapshot(v_run, v_items);
  ASSERT r->>'status' = 'quarantined' AND r->'reasons' ? 'mapped_mass_zero', format('S15g mass zero applied: %s', r);
  ASSERT (SELECT reported_qty FROM public.supplier_products WHERE id = v_spE1) = 6, 'S15h mass zero changed data';

  -- ── S16 decants can never carry supplier units ───────────────────────────
  v_err := pg_temp.try(format(
    'INSERT INTO public.order_items (order_id, variant_id, product_name, brand_name, product_type, size_ml, sku, quantity, unit_price, line_total, supplier_quantity)
     VALUES (%L, %L, ''x'', ''x'', ''decant'', 5, ''x'', 1, 1, 1, 1)', v_o1, vD));
  ASSERT v_err LIKE '23514%', format('S16a decant supplier line accepted: %s', v_err);

  -- ── S17 the sync's verdict for linked bottles ────────────────────────────
  UPDATE public.suppliers
     SET is_enabled = true, sync_enabled = true, shadow_mode = false, purchasing_enabled = true,
         sync_paused_reason = NULL, sync_paused_at = NULL, min_margin_pct = NULL,
         safety_buffer_units = 1, max_units_per_product = 2, checkout_refresh_minutes = 10,
         delivery_note = 'Entrega en 3 dias', last_success_fetched_at = now()
   WHERE id = v_sup;
  INSERT INTO public.product_variants (product_id, product_type, size_ml, price, stock, sku, supplier_available)
  VALUES (v_prod, 'full_size', 75, 45000, 0, 'SUITE-X-' || left(gen_random_uuid()::text, 8), true)
  RETURNING id INTO vX;
  INSERT INTO public.supplier_products (supplier_id, external_id, name, size_ml, reported_qty)
  VALUES (v_sup, 'X1', 'Suite X1', 75, 1)
  RETURNING id INTO v_spX;
  PERFORM pg_temp.act_as(v_admin);
  PERFORM public.admin_confirm_supplier_mapping(v_spX, vX);
  PERFORM pg_temp.act_as_guest();

  -- 1 reported - buffer 1 = nothing to sell: the sync says OUT.
  ASSERT pg_temp.verdict(vX) = 'out', format('S17a qty within buffer: %s', pg_temp.verdict(vX));
  ASSERT pg_temp.offer(vX) = 0, 'S17b out row carries units';
  ASSERT (SELECT delivery_note IS NULL FROM public.get_supplier_offers(ARRAY[vX])), 'S17c out row carries the delivery note';

  -- Buffer 0 (the default): the supplier's single bottle is for sale.
  PERFORM pg_temp.act_as(v_admin);
  PERFORM public.admin_update_supplier_settings(v_sup, '{"safety_buffer_units": 0}');
  PERFORM pg_temp.act_as_guest();
  ASSERT pg_temp.verdict(vX) = 'available' AND pg_temp.offer(vX) = 1,
         format('S17c2 single supplier unit not for sale: %s / %s', pg_temp.verdict(vX), pg_temp.offer(vX));
  UPDATE public.suppliers SET safety_buffer_units = 1 WHERE id = v_sup;

  UPDATE public.supplier_products SET reported_qty = 5 WHERE id = v_spX;
  ASSERT pg_temp.verdict(vX) = 'available' AND pg_temp.offer(vX) = 2, 'S17d stocked supplier product not available';

  UPDATE public.supplier_products SET is_listed = false WHERE id = v_spX;
  ASSERT pg_temp.verdict(vX) = 'out', 'S17e unlisted product not out';
  UPDATE public.supplier_products SET is_listed = true WHERE id = v_spX;

  -- No verdict when the sync cannot give one: the manual flag must stand.
  UPDATE public.suppliers SET shadow_mode = true WHERE id = v_sup;
  ASSERT pg_temp.verdict(vX) IS NULL, 'S17f shadow mode gave a verdict';
  UPDATE public.suppliers SET shadow_mode = false, purchasing_enabled = false WHERE id = v_sup;
  ASSERT pg_temp.verdict(vX) IS NULL, 'S17g selling off gave a verdict';
  UPDATE public.suppliers SET purchasing_enabled = true, is_enabled = false WHERE id = v_sup;
  ASSERT pg_temp.verdict(vX) IS NULL, 'S17h kill switch gave a verdict';
  UPDATE public.suppliers SET is_enabled = true, last_success_fetched_at = now() - interval '1 day' WHERE id = v_sup;
  ASSERT pg_temp.verdict(vX) IS NULL, 'S17i stale data gave a verdict';
  UPDATE public.suppliers SET last_success_fetched_at = now() WHERE id = v_sup;
  UPDATE public.supplier_product_links SET selling_enabled = false WHERE variant_id = vX AND removed_at IS NULL;
  ASSERT pg_temp.verdict(vX) IS NULL, 'S17j disabled link gave a verdict';
  UPDATE public.supplier_product_links SET selling_enabled = true WHERE variant_id = vX AND removed_at IS NULL;
  UPDATE public.suppliers SET min_margin_pct = 500 WHERE id = v_sup;
  ASSERT pg_temp.verdict(vX) IS NULL, 'S17k margin refusal read as out of stock';
  UPDATE public.suppliers SET min_margin_pct = NULL WHERE id = v_sup;
  ASSERT pg_temp.verdict(vB2) IS NULL, 'S17l unlinked bottle gave a verdict';
  ASSERT pg_temp.verdict(vD) IS NULL, 'S17m decant gave a verdict';
  ASSERT pg_temp.verdict(vX) = 'available', 'S17n verdict not restored';

  -- ── S18 checkout-started syncs ───────────────────────────────────────────
  ASSERT NOT has_function_privilege('anon', 'public.supplier_checkout_refresh_targets(jsonb)', 'EXECUTE'), 'S18a anon targets';
  ASSERT NOT has_function_privilege('authenticated', 'public.supplier_checkout_refresh_targets(jsonb)', 'EXECUTE'), 'S18b auth targets';
  ASSERT has_function_privilege('service_role', 'public.supplier_checkout_refresh_targets(jsonb)', 'EXECUTE'), 'S18c service targets';

  -- Fresh data: nothing to refresh.
  ASSERT pg_temp.targets(jsonb_build_array(pg_temp.line(vX, 1))) = '', 'S18d fresh data refreshed';
  UPDATE public.suppliers SET last_success_fetched_at = now() - interval '30 minutes' WHERE id = v_sup;
  ASSERT pg_temp.targets(jsonb_build_array(pg_temp.line(vX, 1))) = 'zz_suite', 'S18e stale data not refreshed';
  -- Own bottles cover the line: the supplier is not needed.
  UPDATE public.product_variants SET stock = 2 WHERE id = vX;
  ASSERT pg_temp.targets(jsonb_build_array(pg_temp.line(vX, 2))) = '', 'S18f own stock covered but refreshed';
  ASSERT pg_temp.targets(jsonb_build_array(pg_temp.line(vX, 3))) = 'zz_suite', 'S18g beyond own stock not refreshed';
  ASSERT pg_temp.targets(jsonb_build_array(pg_temp.line(vX, 2), pg_temp.line(vX, 1))) = 'zz_suite', 'S18h split lines not summed';
  UPDATE public.product_variants SET stock = 0 WHERE id = vX;
  ASSERT pg_temp.targets(jsonb_build_array(pg_temp.line(vB2, 1), pg_temp.line(vD, 1))) = '', 'S18i unlinked lines refreshed';
  ASSERT pg_temp.targets('[{"variant_id":"nope","quantity":"x"}, 7]'::jsonb) = '', 'S18j malformed lines';
  ASSERT pg_temp.targets('{"not":"an array"}'::jsonb) = '', 'S18k non-array payload';
  UPDATE public.suppliers SET shadow_mode = true WHERE id = v_sup;
  ASSERT pg_temp.targets(jsonb_build_array(pg_temp.line(vX, 1))) = '', 'S18l shadow mode refreshed';
  UPDATE public.suppliers SET shadow_mode = false, checkout_refresh_minutes = 0 WHERE id = v_sup;
  ASSERT pg_temp.targets(jsonb_build_array(pg_temp.line(vX, 1))) = '', 'S18m refresh 0 still refreshed';
  UPDATE public.suppliers SET checkout_refresh_minutes = 10 WHERE id = v_sup;

  -- begin_supplier_sync('checkout')
  UPDATE public.suppliers SET last_attempt_at = NULL, last_manual_attempt_at = NULL WHERE id = v_sup;
  r := public.begin_supplier_sync('zz_suite', 'checkout');
  ASSERT (r->>'started')::boolean, format('S18n stale checkout sync did not start: %s', r);
  v_run := (r->>'run_id')::uuid;
  ASSERT (SELECT trigger FROM public.supplier_sync_runs WHERE id = v_run) = 'checkout', 'S18o trigger not recorded';
  ASSERT (SELECT last_manual_attempt_at IS NULL FROM public.suppliers WHERE id = v_sup), 'S18p checkout consumed the manual cooldown';
  ASSERT public.begin_supplier_sync('zz_suite', 'checkout')->>'reason' = 'already_running', 'S18q second checkout run started';
  PERFORM public.finish_supplier_sync(v_run, 'failed', '{"error_code":"network"}');
  ASSERT public.begin_supplier_sync('zz_suite', 'checkout')->>'reason' = 'rate_limited', 'S18r checkout burst not rate limited';
  -- Recent enough data: no supplier request at all.
  UPDATE public.suppliers SET last_attempt_at = now() - interval '3 minutes' WHERE id = v_sup;
  UPDATE public.suppliers SET last_success_fetched_at = now() - interval '5 minutes' WHERE id = v_sup;
  ASSERT public.begin_supplier_sync('zz_suite', 'checkout')->>'reason' = 'fresh', 'S18s fresh data synced again';
  UPDATE public.suppliers SET last_success_fetched_at = now() - interval '30 minutes' WHERE id = v_sup;
  UPDATE public.suppliers SET shadow_mode = true WHERE id = v_sup;
  ASSERT public.begin_supplier_sync('zz_suite', 'checkout')->>'reason' = 'not_selling', 'S18t shadow mode synced';
  UPDATE public.suppliers SET shadow_mode = false, purchasing_enabled = false WHERE id = v_sup;
  ASSERT public.begin_supplier_sync('zz_suite', 'checkout')->>'reason' = 'not_selling', 'S18u selling off synced';
  UPDATE public.suppliers SET purchasing_enabled = true, sync_paused_reason = 'blocked', sync_paused_at = now() WHERE id = v_sup;
  ASSERT public.begin_supplier_sync('zz_suite', 'checkout')->>'reason' = 'paused', 'S18v paused supplier synced';
  UPDATE public.suppliers SET sync_paused_reason = NULL, sync_paused_at = NULL, sync_enabled = false WHERE id = v_sup;
  ASSERT public.begin_supplier_sync('zz_suite', 'checkout')->>'reason' = 'sync_disabled', 'S18w sync off synced';
  UPDATE public.suppliers SET sync_enabled = true WHERE id = v_sup;
  v_err := pg_temp.try($q$SELECT public.begin_supplier_sync('zz_suite', 'webhook')$q$);
  ASSERT v_err IS NOT NULL, 'S18x unknown trigger accepted';
  v_err := pg_temp.try(format(
    $q$INSERT INTO public.supplier_sync_runs (supplier_id, trigger, status, lease_expires_at) VALUES (%L, 'webhook', 'failed', now())$q$, v_sup));
  ASSERT v_err LIKE '23514%', format('S18y unknown trigger stored: %s', v_err);
END $$;

RESET ROLE;
SELECT 'ALL SUPPLIER INVENTORY TESTS PASSED' AS result;

ROLLBACK;
