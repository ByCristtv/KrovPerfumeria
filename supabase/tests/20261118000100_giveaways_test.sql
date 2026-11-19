-- ============================================================================
-- DB-LEVEL TEST SUITE — Sorteos (migrations 20261118000100 / 0200 / 0300
-- and 20261119000100)
-- ============================================================================
-- HOW TO RUN
--   Paste this whole file into the Supabase SQL Editor of the TESTING project
--   and run it AFTER applying the four giveaway migrations, in order.
--
--   Everything happens inside BEGIN ... ROLLBACK: test users, orders, XP
--   events, giveaways, imports, participants and draws never survive.
--
--   PASS -> the final SELECT prints "ALL GIVEAWAY TESTS PASSED".
--   FAIL -> the script aborts with "assertion failed" naming the test, and the
--           transaction rolls back.
--
--   The TESTING project holds real accounts. Assertions are therefore made on
--   this suite's own identities (and on invariants), never on global counts.
--
-- HOW THE CALLER IS FAKED
--   auth.uid() reads request.jwt.claims; act_as() sets it. For GRANT / RLS
--   tests the Postgres role is switched too (SET LOCAL ROLE authenticated /
--   anon), like PostgREST does. Nothing is stubbed.
--
-- TIME
--   now() is frozen inside a transaction, so "the campaign ended" is staged by
--   moving the giveaway's dates directly (as the table owner) — the only
--   direct writes in this suite. Test accounts are created 60 days ago.
--
-- COVERED
--   G1  security: RLS, table grants, function grants, admin-only RPCs
--   G2  configuration validation + config_version + optimistic lock
--   G3  lifecycle / public visibility / public payload privacy
--   G4  imports: preview diff, apply, replace, stale, identical, failed,
--       cancelled, empty, replay, disabled source, closed after end
--   G5  participants: KROV eligibility, separate identities, dedupe,
--       idempotent recalculation, purchase bonus rules (status, refund,
--       period, metric, wholesale, cap), KROV-only bonus, ranks, source
--       disable, config change, ledger invariant
--   G6  exclusions
--   G7  draw prerequisites, summary drift, snapshot, contiguous ranges,
--       replay, one pending candidate, list frozen from the first draw,
--       immutability, privacy (nothing public until confirmed + published)
--   G8  unbiased ticket function vectors
--   G9  winner confirmation: reject (reason) -> redraw from the frozen
--       list minus rejected candidates -> confirm -> final; no candidates
--       left; cancel only without a pending / confirmed candidate
-- ============================================================================

BEGIN;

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

-- Run SQL; NULL on success, the error message otherwise (rolled back).
CREATE OR REPLACE FUNCTION pg_temp.try(p_sql TEXT) RETURNS TEXT
LANGUAGE plpgsql AS $f$
BEGIN
  EXECUTE p_sql;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RETURN SQLERRM;
END $f$;

CREATE OR REPLACE FUNCTION pg_temp.make_user(
  p_id UUID, p_email TEXT, p_name TEXT, p_confirmed BOOLEAN DEFAULT true,
  p_created TIMESTAMPTZ DEFAULT now() - INTERVAL '60 days'
) RETURNS VOID
LANGUAGE plpgsql AS $f$
BEGIN
  INSERT INTO auth.users (
    id, instance_id, aud, role, email, encrypted_password,
    email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at
  ) VALUES (
    p_id, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
    p_email, 'x', CASE WHEN p_confirmed THEN p_created END,
    '{"provider":"email","providers":["email"]}'::jsonb,
    json_build_object('full_name', p_name)::jsonb, p_created, p_created
  );
  -- The signup trigger may or may not copy the name; make it deterministic.
  UPDATE public.profiles SET full_name = p_name WHERE id = p_id;
END $f$;

CREATE OR REPLACE FUNCTION pg_temp.make_order(
  p_user UUID, p_status TEXT, p_subtotal NUMERIC, p_created TIMESTAMPTZ,
  p_payment TEXT DEFAULT NULL, p_wholesale BOOLEAN DEFAULT false, p_discount NUMERIC DEFAULT 0
) RETURNS UUID
LANGUAGE plpgsql AS $f$
DECLARE v_id UUID;
BEGIN
  INSERT INTO public.orders (
    user_id, customer_name, customer_phone, shipping_address, shipping_district,
    shipping_canton, shipping_province, shipping_cost, subtotal, discount, total,
    order_status, payment_status, is_wholesale_order, created_at
  ) VALUES (
    p_user, 'PG Giveaway', '+506 8888 0000', 'x', 'Cariari', 'Pococí', 'Limón',
    0, p_subtotal, p_discount, p_subtotal - p_discount,
    p_status::public.order_status,
    COALESCE(p_payment, CASE WHEN p_status IN ('received', 'shipped') THEN 'paid' ELSE 'pending' END)::public.payment_status,
    p_wholesale, p_created
  ) RETURNING id INTO v_id;
  RETURN v_id;
END $f$;

CREATE OR REPLACE FUNCTION pg_temp.payload(p_slug TEXT, p_extra JSONB DEFAULT '{}'::jsonb)
RETURNS JSONB LANGUAGE sql AS $f$
  SELECT jsonb_build_object(
    'title', 'Sorteo de prueba ' || p_slug,
    'slug', p_slug,
    'short_description', 'Un perfume a elección.',
    'description', 'Descripción larga.',
    'cover_image_url', 'https://abc.supabase.co/storage/v1/object/public/giveaway-images/giveaways/c.webp',
    'card_image_url', NULL,
    'prize_title', 'Perfume a elección',
    'prize_description', 'Valorado en hasta 50 000 colones.',
    'prize_value_crc', 50000,
    'terms', 'Términos y condiciones.',
    'starts_at', now() - INTERVAL '10 days',
    'ends_at', now() + INTERVAL '10 days',
    'audience', 'public',
    'eligible_levels', '[]'::jsonb,
    'require_verified_email', true,
    'display_order', 0,
    'sources', jsonb_build_object(
      'krov', jsonb_build_object('enabled', true, 'base_entries', 1),
      'instagram', jsonb_build_object('enabled', true, 'base_entries', 1),
      'tiktok', jsonb_build_object('enabled', true, 'base_entries', 1)),
    'purchase', jsonb_build_object(
      'enabled', true, 'metric', 'order_count', 'period', 'campaign',
      'period_from', NULL, 'period_to', NULL,
      'eligible_statuses', jsonb_build_array('received', 'shipped'),
      'count_wholesale_orders', true, 'max_entries', NULL,
      'tiers', jsonb_build_array(
        jsonb_build_object('min_value', 1, 'entries', 4),
        jsonb_build_object('min_value', 2, 'entries', 8),
        jsonb_build_object('min_value', 4, 'entries', 12),
        jsonb_build_object('min_value', 7, 'entries', 20))),
    'steps', jsonb_build_array(
      jsonb_build_object('title', 'Crea tu cuenta KROV', 'description', '', 'image_url', NULL,
                         'is_required', true, 'validation_method', 'krov_account'),
      jsonb_build_object('title', 'Comparte la publicación', 'description', 'No se verifica.',
                         'image_url', NULL, 'is_required', false, 'validation_method', 'none'))
  ) || p_extra;
$f$;

-- Stage + upload + finalize an import of plain usernames; returns the batch id.
CREATE OR REPLACE FUNCTION pg_temp.import(p_gw UUID, p_platform TEXT, p_users TEXT[], p_expected INT DEFAULT NULL)
RETURNS UUID
LANGUAGE plpgsql AS $f$
DECLARE
  v_batch UUID;
  v_base  TEXT := CASE p_platform WHEN 'instagram' THEN 'https://www.instagram.com/' ELSE 'https://www.tiktok.com/@' END;
BEGIN
  v_batch := (public.admin_stage_giveaway_import(
    p_gw, p_platform, gen_random_uuid(),
    jsonb_build_object('total_records', cardinality(p_users), 'valid_records', cardinality(p_users),
                       'invalid_records', 0, 'duplicate_records', 0,
                       'file_reports', jsonb_build_array(jsonb_build_object('name', 'followers_1.json'))),
    COALESCE(p_expected, cardinality(p_users))) ->> 'batch_id')::uuid;
  PERFORM public.admin_append_giveaway_import_records(v_batch, (
    SELECT jsonb_agg(jsonb_build_object('u', lower(u), 'd', u, 'h', v_base || u, 't', '2026-09-01T00:00:00Z'))
      FROM unnest(p_users) u));
  PERFORM public.admin_finalize_giveaway_import(v_batch);
  RETURN v_batch;
END $f$;

CREATE OR REPLACE FUNCTION pg_temp.participant(p_gw UUID, p_key TEXT)
RETURNS public.giveaway_participants
LANGUAGE sql AS $f$
  SELECT * FROM public.giveaway_participants WHERE giveaway_id = p_gw AND identity_key = p_key;
$f$;

DO $$
DECLARE
  v_admin  UUID := gen_random_uuid();
  v_ana    UUID := gen_random_uuid();   -- customer, confirmed, purchases
  v_beto   UUID := gen_random_uuid();   -- customer, no purchases
  v_carla  UUID := gen_random_uuid();   -- wholesale, rank 4
  v_dani   UUID := gen_random_uuid();   -- e-mail not confirmed
  v_eva    UUID := gen_random_uuid();   -- suspended
  v_late   UUID := gen_random_uuid();   -- registers after the end
  v_staff  UUID := gen_random_uuid();   -- second admin

  v_gk  UUID;  -- KROV-centric giveaway
  v_gs  UUID;  -- social-only giveaway (drawn)
  v_ge  UUID;  -- empty giveaway
  v_res JSONB;
  v_res2 JSONB;
  v_err TEXT;
  v_cnt BIGINT;
  v_b1  UUID;  v_b2 UUID;  v_b3 UUID;  v_b4 UUID;
  v_p   public.giveaway_participants;
  v_calc1 UUID;  v_calc2 UUID;
  v_ledger_before BIGINT;
  v_upd TIMESTAMPTZ;
  v_ver INTEGER;
  v_sum JSONB;
  v_req UUID := gen_random_uuid();
  v_draw JSONB;
  v_draw2 JSONB;
  v_first_key TEXT;
  v_gx  UUID;  -- every candidate rejected
  v_t BIGINT;
  v_total BIGINT;
  v_public TEXT;
BEGIN
  -- ── Fixtures ─────────────────────────────────────────────────────────────
  PERFORM pg_temp.make_user(v_admin, 'pg-gw-admin@krov.test', 'Admin Uno');
  PERFORM pg_temp.make_user(v_staff, 'pg-gw-staff@krov.test', 'Admin Dos');
  PERFORM pg_temp.make_user(v_ana,   'pg-gw-ana@krov.test',   'Ana María Pérez');
  PERFORM pg_temp.make_user(v_beto,  'pg-gw-beto@krov.test',  'Beto');
  PERFORM pg_temp.make_user(v_carla, 'pg-gw-carla@krov.test', 'Carla Rojas');
  PERFORM pg_temp.make_user(v_dani,  'pg-gw-dani@krov.test',  'Dani Mora', false);
  PERFORM pg_temp.make_user(v_eva,   'pg-gw-eva@krov.test',   'Eva Solís');
  PERFORM pg_temp.make_user(v_late,  'pg-gw-late@krov.test',  'Tardío', true, now() + INTERVAL '11 days');
  UPDATE public.profiles SET role = 'admin' WHERE id IN (v_admin, v_staff);
  UPDATE public.profiles SET role = 'wholesale' WHERE id = v_carla;
  UPDATE public.profiles SET experience_points = 1500  WHERE id = v_ana;    -- level 2
  UPDATE public.profiles SET experience_points = 12000 WHERE id = v_carla;  -- level 4
  UPDATE auth.users SET banned_until = now() + INTERVAL '30 days' WHERE id = v_eva;

  -- Ana: 3 qualifying orders in the campaign + noise that must NOT count.
  PERFORM pg_temp.make_order(v_ana, 'received', 30000, now() - INTERVAL '5 days');
  PERFORM pg_temp.make_order(v_ana, 'shipped',  20000, now() - INTERVAL '4 days');
  PERFORM pg_temp.make_order(v_ana, 'received', 10000, now() - INTERVAL '3 days', NULL, false, 2000);
  PERFORM pg_temp.make_order(v_ana, 'pending',  99000, now() - INTERVAL '2 days');           -- unpaid
  PERFORM pg_temp.make_order(v_ana, 'denied',   99000, now() - INTERVAL '2 days', 'failed'); -- cancelled
  PERFORM pg_temp.make_order(v_ana, 'received', 99000, now() - INTERVAL '2 days', 'refunded'); -- refunded
  PERFORM pg_temp.make_order(v_ana, 'received', 40000, now() - INTERVAL '40 days');          -- before campaign
  -- Carla: one wholesale order in the campaign.
  PERFORM pg_temp.make_order(v_carla, 'shipped', 500000, now() - INTERVAL '6 days', NULL, true);

  -- ══ G1. Security ══════════════════════════════════════════════════════════
  PERFORM pg_temp.act_as(v_ana);
  v_err := pg_temp.try(format('SELECT public.admin_save_giveaway(NULL, %L::jsonb, NULL)', pg_temp.payload('pg-gw-hack')));
  ASSERT v_err LIKE 'giveaway_forbidden%', format('G1a: a customer cannot create a giveaway, got %s', v_err);

  SET LOCAL ROLE anon;
  v_err := NULL;
  BEGIN
    PERFORM public.admin_save_giveaway(NULL, pg_temp.payload('pg-gw-anon'), NULL);
  EXCEPTION WHEN OTHERS THEN v_err := SQLSTATE; END;
  ASSERT v_err = '42501', format('G1b: anon cannot even execute the admin RPC, got %s', v_err);
  v_err := NULL;
  BEGIN
    PERFORM count(*) FROM public.giveaway_participants;
  EXCEPTION WHEN OTHERS THEN v_err := SQLSTATE; END;
  ASSERT v_err = '42501', format('G1c: anon has no table access, got %s', v_err);
  v_err := NULL;
  BEGIN
    PERFORM public.get_public_giveaways(false);
  EXCEPTION WHEN OTHERS THEN v_err := SQLSTATE; END;
  ASSERT v_err IS NULL, format('G1d: the public listing is callable by anon, got %s', v_err);
  RESET ROLE;

  -- Internal functions are not APIs.
  ASSERT NOT has_function_privilege('authenticated', 'public.giveaway_compute_result(uuid)', 'EXECUTE'),
    'G1e: the engine is not callable by authenticated';
  ASSERT NOT has_function_privilege('anon', 'public.giveaway_compute_result(uuid)', 'EXECUTE'),
    'G1e: the engine is not callable by anon';
  ASSERT NOT has_function_privilege('authenticated', 'public.giveaway_ticket_from_bytes(bytea,bigint)', 'EXECUTE'),
    'G1f: the ticket helper is not an API';
  ASSERT NOT has_function_privilege('anon', 'public.admin_execute_giveaway_draw(uuid,uuid,bigint,integer,uuid)', 'EXECUTE'),
    'G1g: anon cannot execute the draw RPC';
  ASSERT NOT has_table_privilege('authenticated', 'public.giveaway_participants', 'INSERT'),
    'G1h: authenticated cannot insert participants';
  ASSERT NOT has_table_privilege('authenticated', 'public.giveaway_entry_ledger', 'UPDATE'),
    'G1i: authenticated cannot update the ledger';
  ASSERT NOT has_table_privilege('authenticated', 'public.giveaway_draws', 'INSERT'),
    'G1j: authenticated cannot insert a draw';
  ASSERT NOT has_function_privilege('anon', 'public.admin_reject_giveaway_candidate(uuid,text)', 'EXECUTE')
         AND NOT has_function_privilege('anon', 'public.admin_confirm_giveaway_winner(uuid,text)', 'EXECUTE'),
    'G1j: anon cannot reject or confirm a candidate';
  ASSERT NOT has_function_privilege('authenticated', 'public.giveaway_redraw_pool(uuid)', 'EXECUTE'),
    'G1j: the redraw pool is not an API';
  ASSERT NOT has_table_privilege('anon', 'public.giveaways', 'SELECT'),
    'G1k: anon cannot read giveaways directly';

  -- ══ G2. Configuration ════════════════════════════════════════════════════
  PERFORM pg_temp.act_as(v_admin);

  v_err := pg_temp.try(format('SELECT public.admin_save_giveaway(NULL, %L::jsonb, NULL)',
    pg_temp.payload('pg-gw-bad1', '{"audience":"registered"}')));
  ASSERT v_err LIKE 'giveaway_audience_source_conflict%', format('G2a: registered + social sources refused, got %s', v_err);

  v_err := pg_temp.try(format('SELECT public.admin_save_giveaway(NULL, %L::jsonb, NULL)',
    jsonb_set(jsonb_set(pg_temp.payload('pg-gw-bad2', '{"audience":"ranks"}'),
      '{sources,instagram,enabled}', 'false'), '{sources,tiktok,enabled}', 'false')));
  ASSERT v_err LIKE 'giveaway_ranks_required%', format('G2b: ranks audience needs ranks, got %s', v_err);

  v_err := pg_temp.try(format('SELECT public.admin_save_giveaway(NULL, %L::jsonb, NULL)',
    jsonb_set(pg_temp.payload('pg-gw-bad3'), '{sources,krov,enabled}', 'false')));
  ASSERT v_err LIKE 'giveaway_step_source_disabled%' OR v_err LIKE 'giveaway_purchase_requires_krov%',
    format('G2c: purchase bonus / KROV step without the KROV source refused, got %s', v_err);

  v_err := pg_temp.try(format('SELECT public.admin_save_giveaway(NULL, %L::jsonb, NULL)',
    jsonb_set(pg_temp.payload('pg-gw-bad4'), '{purchase,tiers}',
      '[{"min_value":2,"entries":4},{"min_value":2,"entries":8}]')));
  ASSERT v_err LIKE 'giveaway_invalid_tiers%', format('G2d: duplicate tier refused, got %s', v_err);

  v_err := pg_temp.try(format('SELECT public.admin_save_giveaway(NULL, %L::jsonb, NULL)',
    pg_temp.payload('pg-gw-bad5', '{"cover_image_url":"javascript:alert(1)"}')));
  ASSERT v_err LIKE 'giveaway_invalid_image%', format('G2e: non-bucket image refused, got %s', v_err);

  v_err := pg_temp.try(format('SELECT public.admin_save_giveaway(NULL, %L::jsonb, NULL)',
    jsonb_set(pg_temp.payload('pg-gw-bad6'), '{purchase,eligible_statuses}', '["pending","received"]')));
  ASSERT v_err LIKE 'giveaway_invalid_order_statuses%', format('G2f: pending orders cannot count, got %s', v_err);

  v_err := pg_temp.try(format('SELECT public.admin_save_giveaway(NULL, %L::jsonb, NULL)',
    jsonb_set(jsonb_set(jsonb_set(jsonb_set(pg_temp.payload('pg-gw-bad7', '{"steps":[]}'),
      '{sources,krov,enabled}', 'false'), '{sources,instagram,enabled}', 'false'),
      '{sources,tiktok,enabled}', 'false'), '{purchase,enabled}', 'false')));
  ASSERT v_err LIKE 'giveaway_no_sources%', format('G2g: at least one source, got %s', v_err);

  v_err := pg_temp.try(format('SELECT public.admin_save_giveaway(NULL, %L::jsonb, NULL)',
    pg_temp.payload('pg-gw-bad8', jsonb_build_object('ends_at', now() - INTERVAL '20 days'))));
  ASSERT v_err LIKE 'giveaway_invalid_dates%', format('G2h: end before start refused, got %s', v_err);

  v_res := public.admin_save_giveaway(NULL, pg_temp.payload('pg-gw-krov'), NULL);
  v_gk := (v_res ->> 'id')::uuid;
  ASSERT (v_res ->> 'config_version')::int = 1, 'G2i: a new giveaway starts at config_version 1';
  ASSERT (SELECT count(*) FROM public.giveaway_source_configs WHERE giveaway_id = v_gk) = 3, 'G2i: three source rows';
  ASSERT (SELECT count(*) FROM public.giveaway_steps WHERE giveaway_id = v_gk) = 2, 'G2i: two steps';
  ASSERT (SELECT status FROM public.giveaways WHERE id = v_gk) = 'draft', 'G2i: created as draft';

  v_err := pg_temp.try(format('SELECT public.admin_save_giveaway(NULL, %L::jsonb, NULL)', pg_temp.payload('pg-gw-krov')));
  ASSERT v_err LIKE 'giveaway_slug_taken%', format('G2j: duplicate slug refused, got %s', v_err);

  v_err := pg_temp.try(format('SELECT public.admin_save_giveaway(%L, %L::jsonb, %L)',
    v_gk, pg_temp.payload('pg-gw-krov'), now() - INTERVAL '1 year'));
  ASSERT v_err LIKE 'giveaway_stale%', format('G2k: stale edit refused, got %s', v_err);

  -- Presentation-only edit keeps the engine version; an engine edit bumps it.
  SELECT updated_at INTO v_upd FROM public.giveaways WHERE id = v_gk;
  v_res := public.admin_save_giveaway(v_gk, pg_temp.payload('pg-gw-krov', '{"title":"Nuevo título del sorteo"}'), v_upd);
  ASSERT (v_res ->> 'config_version')::int = 1, 'G2l: a title change is not an engine change';
  SELECT updated_at INTO v_upd FROM public.giveaways WHERE id = v_gk;
  v_res := public.admin_save_giveaway(v_gk,
    jsonb_set(pg_temp.payload('pg-gw-krov', '{"title":"Nuevo título del sorteo"}'), '{sources,krov,base_entries}', '2'), v_upd);
  ASSERT (v_res ->> 'config_version')::int = 2, 'G2m: base entries change bumps config_version';
  ASSERT (SELECT count(*) FROM public.giveaway_audit_log WHERE giveaway_id = v_gk) = 3, 'G2n: every save is audited';

  -- Restore base entries = 1 for the rest of the suite (version 3).
  SELECT updated_at INTO v_upd FROM public.giveaways WHERE id = v_gk;
  PERFORM public.admin_save_giveaway(v_gk, pg_temp.payload('pg-gw-krov'), v_upd);

  -- ══ G3. Lifecycle and public visibility ══════════════════════════════════
  PERFORM pg_temp.act_as_guest();
  SET LOCAL ROLE anon;
  ASSERT NOT EXISTS (SELECT 1 FROM jsonb_array_elements(public.get_public_giveaways(false)) e
                      WHERE e ->> 'slug' = 'pg-gw-krov'), 'G3a: drafts are not public';
  ASSERT public.get_public_giveaway('pg-gw-krov') IS NULL, 'G3a: a draft detail is not public';
  RESET ROLE;

  PERFORM pg_temp.act_as(v_admin);
  v_res := public.admin_set_giveaway_status(v_gk, 'publish', now() + INTERVAL '2 days', NULL);
  ASSERT v_res ->> 'status' = 'published', 'G3b: published';
  PERFORM pg_temp.act_as_guest();
  SET LOCAL ROLE anon;
  ASSERT public.get_public_giveaway('pg-gw-krov') IS NULL, 'G3c: scheduled publication is not visible yet';
  RESET ROLE;

  PERFORM pg_temp.act_as(v_admin);
  v_res := public.admin_set_giveaway_status(v_gk, 'publish', NULL, NULL);  -- re-time to now
  PERFORM pg_temp.act_as_guest();
  SET LOCAL ROLE anon;
  v_res := public.get_public_giveaway('pg-gw-krov');
  ASSERT v_res IS NOT NULL, 'G3d: published giveaway is visible';
  ASSERT v_res ->> 'status' = 'active', format('G3d: status is derived from dates, got %s', v_res ->> 'status');
  ASSERT EXISTS (SELECT 1 FROM jsonb_array_elements(public.get_public_giveaways(true)) e
                  WHERE e ->> 'slug' = 'pg-gw-krov'), 'G3e: active giveaways are in the active-only list';
  v_public := v_res::text || public.get_public_giveaways(false)::text;
  ASSERT v_public NOT LIKE '%@krov.test%', 'G3f: no e-mail in public payloads';
  ASSERT v_res -> 'participants' IS NULL AND v_res -> 'created_by' IS NULL AND v_res -> 'config_version' IS NULL,
    'G3f: no private fields in the public payload';
  ASSERT jsonb_array_length(v_res -> 'steps') = 2, 'G3g: steps are public';
  RESET ROLE;

  -- ══ G4. Imports ══════════════════════════════════════════════════════════
  PERFORM pg_temp.act_as(v_admin);

  v_err := pg_temp.try(format(
    'SELECT public.admin_stage_giveaway_import(%L, ''instagram'', gen_random_uuid(), ''{}''::jsonb, 0)', v_gk));
  ASSERT v_err LIKE 'import_empty%', format('G4a: an empty import is refused, got %s', v_err);

  v_b1 := pg_temp.import(v_gk, 'instagram', ARRAY['cristian_sol29', 'Maria.Rojas', 'pg_ana', 'zeta']);
  SELECT * INTO v_res FROM to_jsonb((SELECT b FROM public.giveaway_import_batches b WHERE b.id = v_b1)) AS t(v_res);
  ASSERT v_res ->> 'status' = 'previewed', 'G4b: finalize produces a preview';
  ASSERT (v_res ->> 'diff_added')::int = 4 AND (v_res ->> 'diff_deactivated')::int = 0,
    'G4b: first import adds every record';
  ASSERT public.giveaway_active_batch(v_gk, 'instagram') IS NULL, 'G4c: a preview is not active';

  v_res := public.admin_apply_giveaway_import(v_b1, NULL);
  ASSERT public.giveaway_active_batch(v_gk, 'instagram') = v_b1, 'G4d: confirmed import is the active snapshot';
  v_res := public.admin_apply_giveaway_import(v_b1, NULL);
  ASSERT (v_res ->> 'replayed')::boolean, 'G4e: confirming twice is a no-op replay';

  -- Second import: one removed (zeta), one display change (MARIA.ROJAS), one new.
  v_b2 := pg_temp.import(v_gk, 'instagram', ARRAY['cristian_sol29', 'MARIA.ROJAS', 'pg_ana', 'nuevo_1']);
  SELECT to_jsonb(b) INTO v_res FROM public.giveaway_import_batches b WHERE b.id = v_b2;
  ASSERT (v_res ->> 'diff_unchanged')::int = 2, format('G4f: unchanged = 2, got %s', v_res ->> 'diff_unchanged');
  ASSERT (v_res ->> 'diff_updated')::int = 1, 'G4f: updated = 1 (display change)';
  ASSERT (v_res ->> 'diff_added')::int = 1, 'G4f: added = 1';
  ASSERT (v_res ->> 'diff_deactivated')::int = 1, 'G4f: deactivated = 1 (zeta)';
  ASSERT (v_res ->> 'base_batch_id')::uuid = v_b1, 'G4f: preview is based on the active batch';

  v_err := pg_temp.try(format('SELECT public.admin_apply_giveaway_import(%L, NULL)', v_b2));
  ASSERT v_err LIKE 'import_stale%', format('G4g: apply with the wrong expected base is refused, got %s', v_err);

  -- A third preview supersedes the open one.
  v_b3 := pg_temp.import(v_gk, 'instagram', ARRAY['cristian_sol29', 'MARIA.ROJAS', 'pg_ana', 'nuevo_1']);
  ASSERT (SELECT status FROM public.giveaway_import_batches WHERE id = v_b2) = 'cancelled',
    'G4h: an older open preview is cancelled by a newer one';
  v_err := pg_temp.try(format('SELECT public.admin_apply_giveaway_import(%L, %L)', v_b2, v_b1));
  ASSERT v_err LIKE 'import_not_previewed%', format('G4h: a cancelled preview can never be applied, got %s', v_err);

  PERFORM public.admin_apply_giveaway_import(v_b3, v_b1);
  ASSERT public.giveaway_active_batch(v_gk, 'instagram') = v_b3, 'G4i: the new snapshot replaced the old one';
  ASSERT (SELECT status FROM public.giveaway_import_batches WHERE id = v_b1) = 'superseded',
    'G4i: the old snapshot is kept as superseded';
  ASSERT (SELECT count(*) FROM public.giveaway_import_records WHERE batch_id = v_b1) = 4,
    'G4i: superseded records are kept for audit';

  -- Identical content cannot be re-applied.
  v_b4 := pg_temp.import(v_gk, 'instagram', ARRAY['cristian_sol29', 'MARIA.ROJAS', 'pg_ana', 'nuevo_1']);
  v_err := pg_temp.try(format('SELECT public.admin_apply_giveaway_import(%L, %L)', v_b4, v_b3));
  ASSERT v_err LIKE 'import_identical%', format('G4j: identical snapshot refused, got %s', v_err);
  PERFORM public.admin_cancel_giveaway_import(v_b4);

  -- Incomplete upload -> failed; the active snapshot is untouched.
  v_b4 := pg_temp.import(v_gk, 'instagram', ARRAY['solo_uno'], 5);
  ASSERT (SELECT status FROM public.giveaway_import_batches WHERE id = v_b4) = 'failed', 'G4k: incomplete upload fails';
  ASSERT public.giveaway_active_batch(v_gk, 'instagram') = v_b3, 'G4k: a failed import never replaces the snapshot';
  v_err := pg_temp.try(format('SELECT public.admin_apply_giveaway_import(%L, %L)', v_b4, v_b3));
  ASSERT v_err LIKE 'import_not_previewed%', 'G4k: a failed import cannot be applied';

  -- Duplicates within an upload collapse to one record.
  v_b4 := (public.admin_stage_giveaway_import(v_gk, 'tiktok', gen_random_uuid(),
            '{"total_records":3,"valid_records":3,"duplicate_records":1}', 2) ->> 'batch_id')::uuid;
  v_res := public.admin_append_giveaway_import_records(v_b4,
    '[{"u":"cristian_sol29","d":"cristian_sol29"},{"u":"cristian_sol29","d":"Cristian_Sol29"},{"u":"pg_tt_only","d":"pg_tt_only"}]');
  ASSERT (v_res ->> 'inserted')::int = 2, 'G4l: a duplicate username is stored once';
  PERFORM public.admin_finalize_giveaway_import(v_b4);
  PERFORM public.admin_apply_giveaway_import(v_b4, NULL);

  -- Request-id replay returns the same batch.
  v_req := gen_random_uuid();
  v_res := public.admin_stage_giveaway_import(v_gk, 'tiktok', v_req, '{}', 1);
  v_res2 := public.admin_stage_giveaway_import(v_gk, 'tiktok', v_req, '{}', 1);
  ASSERT v_res ->> 'batch_id' = v_res2 ->> 'batch_id' AND (v_res2 ->> 'replayed')::boolean,
    'G4m: a retried upload returns the same batch';
  PERFORM public.admin_cancel_giveaway_import((v_res ->> 'batch_id')::uuid);

  -- Invalid records are refused by the database too.
  v_b1 := (public.admin_stage_giveaway_import(v_gk, 'tiktok', gen_random_uuid(), '{}', 1) ->> 'batch_id')::uuid;
  v_err := pg_temp.try(format('SELECT public.admin_append_giveaway_import_records(%L, %L::jsonb)',
    v_b1, '[{"u":"Bad Name!","d":"Bad Name!"}]'));
  ASSERT v_err LIKE 'import_invalid_records%', format('G4n: malformed usernames refused, got %s', v_err);
  PERFORM public.admin_cancel_giveaway_import(v_b1);

  -- ══ G5. Participant generation ═══════════════════════════════════════════
  v_res := public.admin_recalculate_giveaway(v_gk);
  ASSERT (v_res ->> 'changed')::boolean, 'G5a: first calculation writes';
  v_calc1 := (v_res ->> 'calculation_id')::uuid;

  v_p := pg_temp.participant(v_gk, 'krov:' || v_ana);
  ASSERT v_p.is_eligible AND v_p.is_active, 'G5b: Ana is an eligible KROV identity';
  -- campaign orders: received 30k, shipped 20k, received 10k-2k = 3 orders -> tier 2 -> 8
  ASSERT v_p.total_entries = 1 + 8, format('G5c: Ana = 1 base + 8 bonus (3 orders), got %s', v_p.total_entries);
  ASSERT (SELECT (details ->> 'orders')::int FROM public.giveaway_entry_ledger
           WHERE participant_id = v_p.id AND calculation_id = v_calc1 AND reason = 'purchase_bonus') = 3,
    'G5c: pending, denied, refunded and pre-campaign orders do not count';

  v_p := pg_temp.participant(v_gk, 'krov:' || v_beto);
  ASSERT v_p.is_eligible AND v_p.total_entries = 1, 'G5d: Beto: base entry, no purchases';
  ASSERT (pg_temp.participant(v_gk, 'krov:' || v_dani)).ineligible_reason = 'email_unverified', 'G5e: unconfirmed e-mail';
  ASSERT (pg_temp.participant(v_gk, 'krov:' || v_eva)).ineligible_reason = 'account_suspended', 'G5f: suspended account';
  ASSERT (pg_temp.participant(v_gk, 'krov:' || v_admin)).ineligible_reason = 'staff_account', 'G5g: admins never qualify';
  ASSERT (pg_temp.participant(v_gk, 'krov:' || v_late)).ineligible_reason = 'registered_after_end', 'G5h: late signup';
  ASSERT (pg_temp.participant(v_gk, 'krov:' || v_dani)).total_entries = 0, 'G5e: ineligible = 0 entries';

  -- Separate identities: the same handle on Instagram and TikTok = two.
  ASSERT (pg_temp.participant(v_gk, 'instagram:cristian_sol29')).is_eligible, 'G5i: Instagram identity';
  ASSERT (pg_temp.participant(v_gk, 'tiktok:cristian_sol29')).is_eligible, 'G5i: TikTok identity';
  ASSERT (SELECT count(*) FROM public.giveaway_participants
           WHERE giveaway_id = v_gk AND identity_key LIKE '%:cristian_sol29') = 2, 'G5i: exactly two identities';
  ASSERT (SELECT count(*) FROM public.giveaway_participants
           WHERE giveaway_id = v_gk AND identity_key = 'tiktok:cristian_sol29') = 1, 'G5j: no duplicate within a source';
  -- Social identities never receive purchase bonuses, whatever their name.
  ASSERT (pg_temp.participant(v_gk, 'instagram:pg_ana')).total_entries = 1, 'G5k: social = base only';
  ASSERT NOT EXISTS (SELECT 1 FROM public.giveaway_entry_ledger
                      WHERE giveaway_id = v_gk AND reason = 'purchase_bonus' AND source <> 'krov'),
    'G5k: purchase bonuses are KROV-only';
  -- The removed follower (zeta) is not a participant through the new snapshot.
  ASSERT pg_temp.participant(v_gk, 'instagram:zeta') IS NULL
         OR NOT (pg_temp.participant(v_gk, 'instagram:zeta')).is_active, 'G5l: absent from the snapshot = not active';
  -- Display username follows the latest snapshot.
  ASSERT (pg_temp.participant(v_gk, 'instagram:maria.rojas')).username = 'MARIA.ROJAS', 'G5m: provenance follows the snapshot';

  -- Idempotent recalculation.
  SELECT count(*) INTO v_ledger_before FROM public.giveaway_entry_ledger WHERE giveaway_id = v_gk;
  v_res := public.admin_recalculate_giveaway(v_gk);
  ASSERT NOT (v_res ->> 'changed')::boolean, 'G5n: unchanged inputs -> no new calculation';
  ASSERT (v_res ->> 'calculation_id')::uuid = v_calc1, 'G5n: same calculation';
  ASSERT (SELECT count(*) FROM public.giveaway_entry_ledger WHERE giveaway_id = v_gk) = v_ledger_before,
    'G5n: no ledger rows added';
  ASSERT (pg_temp.participant(v_gk, 'krov:' || v_ana)).total_entries = 9, 'G5n: entries not multiplied';

  -- Refund after the fact: Ana's 20k shipped order is refunded -> 2 orders -> 8 still (tier 2).
  UPDATE public.orders SET payment_status = 'refunded'
   WHERE user_id = v_ana AND order_status = 'shipped';
  -- ...and one more refund drops her to tier 1 (4).
  UPDATE public.orders SET payment_status = 'refunded'
   WHERE user_id = v_ana AND subtotal = 10000;
  v_res := public.admin_recalculate_giveaway(v_gk);
  ASSERT (v_res ->> 'changed')::boolean, 'G5o: a refund changes the result';
  ASSERT (pg_temp.participant(v_gk, 'krov:' || v_ana)).total_entries = 1 + 4, 'G5o: refunded orders stop counting';

  -- All-time period counts the pre-campaign order: 2 orders -> tier 2 -> 8.
  SELECT updated_at INTO v_upd FROM public.giveaways WHERE id = v_gk;
  PERFORM public.admin_save_giveaway(v_gk, jsonb_set(pg_temp.payload('pg-gw-krov'), '{purchase,period}', '"all_time"'), v_upd);
  PERFORM public.admin_recalculate_giveaway(v_gk);
  ASSERT (pg_temp.participant(v_gk, 'krov:' || v_ana)).total_entries = 1 + 8, 'G5p: all-time period includes older orders';

  -- Amount metric: 30k + 40k = 70 000 colones; tiers in colones.
  SELECT updated_at INTO v_upd FROM public.giveaways WHERE id = v_gk;
  PERFORM public.admin_save_giveaway(v_gk,
    jsonb_set(jsonb_set(jsonb_set(pg_temp.payload('pg-gw-krov'), '{purchase,period}', '"all_time"'),
      '{purchase,metric}', '"order_amount"'),
      '{purchase,tiers}', '[{"min_value":25000,"entries":2},{"min_value":50000,"entries":5},{"min_value":100000,"entries":10}]'),
    v_upd);
  PERFORM public.admin_recalculate_giveaway(v_gk);
  ASSERT (pg_temp.participant(v_gk, 'krov:' || v_ana)).total_entries = 1 + 5, 'G5q: amount tier 50 000+ -> 5';
  -- Wholesale orders count by default (Carla 500 000 -> 10)...
  ASSERT (pg_temp.participant(v_gk, 'krov:' || v_carla)).total_entries = 1 + 10, 'G5r: wholesale orders count by default';
  -- ...and can be excluded, with a cap applied as well.
  SELECT updated_at INTO v_upd FROM public.giveaways WHERE id = v_gk;
  PERFORM public.admin_save_giveaway(v_gk,
    jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(pg_temp.payload('pg-gw-krov'), '{purchase,period}', '"all_time"'),
      '{purchase,metric}', '"order_amount"'),
      '{purchase,tiers}', '[{"min_value":25000,"entries":2},{"min_value":50000,"entries":5},{"min_value":100000,"entries":10}]'),
      '{purchase,count_wholesale_orders}', 'false'), '{purchase,max_entries}', '3'),
    v_upd);
  PERFORM public.admin_recalculate_giveaway(v_gk);
  ASSERT (pg_temp.participant(v_gk, 'krov:' || v_carla)).total_entries = 1, 'G5s: wholesale excluded on request';
  ASSERT (pg_temp.participant(v_gk, 'krov:' || v_ana)).total_entries = 1 + 3, 'G5t: max_entries caps the bonus';

  -- XP metric reads profile_experience_events of eligible orders only.
  INSERT INTO public.profile_experience_events (user_id, order_id, xp_earned)
  SELECT v_ana, o.id, 700 FROM public.orders o WHERE o.user_id = v_ana AND o.subtotal = 30000;
  INSERT INTO public.profile_experience_events (user_id, order_id, xp_earned)
  SELECT v_ana, o.id, 9999 FROM public.orders o WHERE o.user_id = v_ana AND o.order_status = 'denied';
  SELECT updated_at INTO v_upd FROM public.giveaways WHERE id = v_gk;
  PERFORM public.admin_save_giveaway(v_gk,
    jsonb_set(jsonb_set(pg_temp.payload('pg-gw-krov'), '{purchase,metric}', '"order_xp"'),
      '{purchase,tiers}', '[{"min_value":500,"entries":6},{"min_value":5000,"entries":50}]'), v_upd);
  PERFORM public.admin_recalculate_giveaway(v_gk);
  ASSERT (pg_temp.participant(v_gk, 'krov:' || v_ana)).total_entries = 1 + 6,
    format('G5u: XP metric = 700 (denied order XP ignored), got %s', (pg_temp.participant(v_gk, 'krov:' || v_ana)).total_entries);

  -- Configuration change: KROV base entries 3 -> totals follow.
  SELECT updated_at INTO v_upd FROM public.giveaways WHERE id = v_gk;
  PERFORM public.admin_save_giveaway(v_gk, jsonb_set(pg_temp.payload('pg-gw-krov'), '{sources,krov,base_entries}', '3'), v_upd);
  PERFORM public.admin_recalculate_giveaway(v_gk);
  ASSERT (pg_temp.participant(v_gk, 'krov:' || v_beto)).total_entries = 3, 'G5v: base entries change applied';

  -- Rank-restricted audience: social off, only level 4 qualifies.
  SELECT updated_at INTO v_upd FROM public.giveaways WHERE id = v_gk;
  PERFORM public.admin_save_giveaway(v_gk,
    jsonb_set(jsonb_set(pg_temp.payload('pg-gw-krov', '{"audience":"ranks","eligible_levels":[4]}'),
      '{sources,instagram,enabled}', 'false'), '{sources,tiktok,enabled}', 'false'), v_upd);
  PERFORM public.admin_recalculate_giveaway(v_gk);
  ASSERT (pg_temp.participant(v_gk, 'krov:' || v_carla)).is_eligible, 'G5w: rank 4 qualifies';
  ASSERT (pg_temp.participant(v_gk, 'krov:' || v_ana)).ineligible_reason = 'rank_not_eligible', 'G5w: rank 2 does not';
  ASSERT (pg_temp.participant(v_gk, 'krov:' || v_beto)).ineligible_reason = 'rank_not_eligible', 'G5w: rank 1 does not';
  v_p := pg_temp.participant(v_gk, 'instagram:cristian_sol29');
  ASSERT NOT v_p.is_active AND v_p.ineligible_reason = 'source_disabled' AND v_p.total_entries = 0,
    'G5x: a disabled source deactivates its identities (kept, explained)';

  -- KROV disabled (social on, public): every KROV identity deactivated.
  SELECT updated_at INTO v_upd FROM public.giveaways WHERE id = v_gk;
  PERFORM public.admin_save_giveaway(v_gk,
    jsonb_set(jsonb_set(pg_temp.payload('pg-gw-krov', '{"steps":[]}'), '{sources,krov,enabled}', 'false'),
      '{purchase,enabled}', 'false'), v_upd);
  PERFORM public.admin_recalculate_giveaway(v_gk);
  ASSERT NOT (pg_temp.participant(v_gk, 'krov:' || v_carla)).is_active, 'G5y: KROV disabled';
  ASSERT (pg_temp.participant(v_gk, 'instagram:cristian_sol29')).is_active, 'G5y: social re-enabled and active again';

  -- Ledger invariant across the whole giveaway.
  ASSERT NOT EXISTS (
    SELECT 1 FROM public.giveaway_participants gp
     WHERE gp.giveaway_id = v_gk
       AND gp.total_entries <> COALESCE((SELECT sum(e.entries) FROM public.giveaway_entry_ledger e
                                          WHERE e.participant_id = gp.id
                                            AND e.calculation_id = gp.last_calculation_id), 0)),
    'G5z: every total equals its ledger rows';
  ASSERT (SELECT count(*) FROM public.giveaway_calculations WHERE giveaway_id = v_gk) >= 8,
    'G5z: calculation history is kept';

  -- Customers cannot read participants (RLS) nor recalculate.
  PERFORM pg_temp.act_as(v_ana);
  SET LOCAL ROLE authenticated;
  ASSERT (SELECT count(*) FROM public.giveaway_participants) = 0, 'G1l: RLS hides participants from customers';
  ASSERT (SELECT count(*) FROM public.giveaway_import_records) = 0, 'G1l: RLS hides imported followers';
  RESET ROLE;
  v_err := pg_temp.try(format('SELECT public.admin_recalculate_giveaway(%L)', v_gk));
  ASSERT v_err LIKE 'giveaway_forbidden%', 'G1m: customers cannot recalculate';
  v_err := pg_temp.try(format('SELECT * FROM public.admin_list_giveaway_participants(%L)', v_gk));
  ASSERT v_err LIKE 'giveaway_forbidden%', 'G1m: customers cannot list participants';

  -- ══ G6/G7. Social-only giveaway: exclusions and the draw ═════════════════
  PERFORM pg_temp.act_as(v_admin);
  v_res := public.admin_save_giveaway(NULL,
    jsonb_set(jsonb_set(jsonb_set(jsonb_set(pg_temp.payload('pg-gw-social', '{"steps":[]}'),
      '{sources,krov,enabled}', 'false'), '{purchase,enabled}', 'false'),
      '{sources,instagram,base_entries}', '5'), '{sources,tiktok,base_entries}', '15'),
    NULL);
  v_gs := (v_res ->> 'id')::uuid;
  PERFORM public.admin_set_giveaway_status(v_gs, 'publish', NULL, NULL);
  PERFORM public.admin_apply_giveaway_import(pg_temp.import(v_gs, 'instagram', ARRAY['alpha']), NULL);
  PERFORM public.admin_apply_giveaway_import(pg_temp.import(v_gs, 'tiktok', ARRAY['beta', 'gamma', 'delta']), NULL);
  PERFORM public.admin_recalculate_giveaway(v_gs);

  v_sum := public.admin_get_giveaway_draw_summary(v_gs);
  ASSERT (v_sum ->> 'eligible_entries')::bigint = 5 + 15 * 3, 'G7a: weighted totals';
  ASSERT NOT (v_sum -> 'checks' ->> 'ended')::boolean, 'G7a: not ended yet';
  v_err := pg_temp.try(format('SELECT public.admin_execute_giveaway_draw(%L, %L, 50, 4, gen_random_uuid())',
    v_gs, v_sum -> 'calculation' ->> 'id'));
  ASSERT v_err LIKE 'giveaway_not_ended%', format('G7b: no draw before the end, got %s', v_err);

  -- Exclusions need a reason; customers cannot exclude.
  v_p := pg_temp.participant(v_gs, 'tiktok:delta');
  v_err := pg_temp.try(format('SELECT public.admin_set_giveaway_participant_exclusion(%L, true, %L)', v_p.id, ''));
  ASSERT v_err LIKE 'giveaway_reason_required%', 'G6a: exclusion needs a reason';
  PERFORM pg_temp.act_as(v_ana);
  v_err := pg_temp.try(format('SELECT public.admin_set_giveaway_participant_exclusion(%L, true, %L)', v_p.id, 'Cuenta falsa'));
  ASSERT v_err LIKE 'giveaway_forbidden%', 'G6b: customers cannot exclude';
  PERFORM pg_temp.act_as(v_admin);
  PERFORM public.admin_set_giveaway_participant_exclusion(v_p.id, true, 'Cuenta duplicada / bot');
  v_p := pg_temp.participant(v_gs, 'tiktok:delta');
  ASSERT v_p.excluded_at IS NOT NULL AND v_p.excluded_by = v_admin AND v_p.exclusion_reason = 'Cuenta duplicada / bot',
    'G6c: exclusion records who and why';
  ASSERT v_p.total_entries = 15, 'G6c: exclusion does not silently rewrite the computed entries';
  ASSERT EXISTS (SELECT 1 FROM public.giveaway_audit_log
                  WHERE giveaway_id = v_gs AND action = 'participant.exclude'
                    AND details ->> 'participant_id' = v_p.id::text), 'G6d: exclusion audited';

  -- An open preview blocks the draw (created before the end: imports close then).
  v_b1 := pg_temp.import(v_gs, 'instagram', ARRAY['alpha', 'omega']);

  -- The campaign ends (staged as the owner: now() is frozen in a transaction).
  UPDATE public.giveaways SET starts_at = now() - INTERVAL '30 days', ends_at = now() - INTERVAL '1 hour'
   WHERE id = v_gs;

  v_err := pg_temp.try(format('SELECT public.admin_stage_giveaway_import(%L, ''tiktok'', gen_random_uuid(), ''{}''::jsonb, 1)', v_gs));
  ASSERT v_err LIKE 'giveaway_imports_closed%', format('G4o: imports close at the end date, got %s', v_err);

  v_sum := public.admin_get_giveaway_draw_summary(v_gs);
  v_err := pg_temp.try(format('SELECT public.admin_execute_giveaway_draw(%L, %L, %s, %s, gen_random_uuid())',
    v_gs, v_sum -> 'calculation' ->> 'id', v_sum ->> 'eligible_entries', v_sum ->> 'eligible_participants'));
  ASSERT v_err LIKE 'giveaway_pending_imports%', format('G7c: open preview blocks the draw, got %s', v_err);
  PERFORM public.admin_cancel_giveaway_import(v_b1);

  -- Recalculate after the end (the purchase window moved -> new hash).
  PERFORM public.admin_recalculate_giveaway(v_gs);
  v_sum := public.admin_get_giveaway_draw_summary(v_gs);
  ASSERT (v_sum ->> 'eligible_entries')::bigint = 5 + 15 * 2, 'G7d: the excluded participant is out of the draw total';
  ASSERT (v_sum ->> 'eligible_participants')::int = 3, 'G7d: three drawable identities';
  ASSERT (v_sum -> 'checks' ->> 'ended')::boolean AND (v_sum -> 'checks' ->> 'no_pending_imports')::boolean,
    'G7d: prerequisites met';

  v_err := pg_temp.try(format('SELECT public.admin_execute_giveaway_draw(%L, %L, 999, 3, gen_random_uuid())',
    v_gs, v_sum -> 'calculation' ->> 'id'));
  ASSERT v_err LIKE 'giveaway_summary_changed%', format('G7e: totals must match the confirmed summary, got %s', v_err);
  v_err := pg_temp.try(format('SELECT public.admin_execute_giveaway_draw(%L, %L, 35, 3, gen_random_uuid())',
    v_gs, gen_random_uuid()));
  ASSERT v_err LIKE 'giveaway_calculation_changed%', 'G7f: must name the latest calculation';

  PERFORM pg_temp.act_as(v_ana);
  v_err := pg_temp.try(format('SELECT public.admin_execute_giveaway_draw(%L, %L, 35, 3, gen_random_uuid())',
    v_gs, v_sum -> 'calculation' ->> 'id'));
  ASSERT v_err LIKE 'giveaway_forbidden%', 'G7g: customers cannot draw';
  PERFORM pg_temp.act_as(v_admin);

  -- The draw.
  v_req := gen_random_uuid();
  v_draw := public.admin_execute_giveaway_draw(v_gs, (v_sum -> 'calculation' ->> 'id')::uuid, 35, 3, v_req);
  ASSERT NOT (v_draw ->> 'replayed')::boolean, 'G7h: executed';
  ASSERT (v_draw ->> 'total_entries')::bigint = 35 AND (v_draw ->> 'participant_count')::int = 3, 'G7h: totals frozen';
  ASSERT (v_draw ->> 'draw_number')::int = 1 AND v_draw ->> 'outcome' = 'pending', 'G7h: attempt 1 is a pending candidate';
  ASSERT (SELECT status FROM public.giveaways WHERE id = v_gs) = 'published',
    'G7h: the giveaway is NOT final until a candidate is confirmed';
  ASSERT v_draw ->> 'winner_public_label' IN ('@alpha', '@beta', '@gamma'), 'G7h: the winner is a drawable identity';

  -- Snapshot: deterministic order, contiguous half-open ranges.
  ASSERT (SELECT string_agg(identity_key || '=' || ticket_from || '-' || ticket_to, ',' ORDER BY ordinal)
            FROM public.giveaway_draw_entries WHERE draw_id = (v_draw ->> 'draw_id')::uuid)
         = 'instagram:alpha=0-5,tiktok:beta=5-20,tiktok:gamma=20-35', 'G7i: cumulative ranges';
  ASSERT NOT EXISTS (SELECT 1 FROM public.giveaway_draw_entries
                      WHERE draw_id = (v_draw ->> 'draw_id')::uuid AND identity_key = 'tiktok:delta'),
    'G7j: excluded participants are never in the snapshot';
  FOR v_t IN 0..34 LOOP
    ASSERT (SELECT count(*) FROM public.giveaway_draw_entries
             WHERE draw_id = (v_draw ->> 'draw_id')::uuid AND ticket_from <= v_t AND v_t < ticket_to) = 1,
      format('G7k: ticket %s maps to exactly one participant', v_t);
  END LOOP;
  ASSERT EXISTS (SELECT 1 FROM public.giveaway_draw_entries e JOIN public.giveaway_draws d ON d.id = e.draw_id
                  WHERE d.id = (v_draw ->> 'draw_id')::uuid AND e.ordinal = d.winner_ordinal
                    AND e.ticket_from <= d.winning_ticket AND d.winning_ticket < e.ticket_to),
    'G7l: the winner owns the winning ticket';

  -- Replay / second request.
  v_res := public.admin_execute_giveaway_draw(v_gs, (v_sum -> 'calculation' ->> 'id')::uuid, 35, 3, v_req);
  ASSERT (v_res ->> 'replayed')::boolean AND v_res ->> 'draw_id' = v_draw ->> 'draw_id'
         AND v_res ->> 'winning_ticket' = v_draw ->> 'winning_ticket', 'G7m: retry returns the SAME draw';
  v_err := pg_temp.try(format('SELECT public.admin_execute_giveaway_draw(%L, %L, 35, 3, gen_random_uuid())',
    v_gs, v_sum -> 'calculation' ->> 'id'));
  ASSERT v_err LIKE 'giveaway_candidate_pending%', format('G7n: no new draw while a candidate is pending, got %s', v_err);
  v_err := pg_temp.try(format(
    'INSERT INTO public.giveaway_draws (giveaway_id, calculation_id, calculation_hash, config_version, request_id, total_entries, participant_count, snapshot_hash, random_source, random_sample_hex, winning_ticket, winner_ordinal, winner_participant_id, winner_identity_key, winner_source, winner_public_label) SELECT giveaway_id, calculation_id, calculation_hash, config_version, gen_random_uuid(), total_entries, participant_count, snapshot_hash, random_source, random_sample_hex, winning_ticket, winner_ordinal, winner_participant_id, winner_identity_key, winner_source, winner_public_label FROM public.giveaway_draws WHERE id = %L',
    v_draw ->> 'draw_id'));
  ASSERT v_err IS NOT NULL, 'G7o: even a direct insert cannot add a second winner';

  -- Immutability, even for the table owner.
  v_err := pg_temp.try(format('UPDATE public.giveaway_draw_entries SET entries = entries + 1, ticket_to = ticket_to + 1 WHERE draw_id = %L', v_draw ->> 'draw_id'));
  ASSERT v_err LIKE 'giveaway_draw_immutable%', format('G7p: snapshot rows cannot change, got %s', v_err);
  v_err := pg_temp.try(format('DELETE FROM public.giveaway_draw_entries WHERE draw_id = %L', v_draw ->> 'draw_id'));
  ASSERT v_err LIKE 'giveaway_draw_immutable%', 'G7p: snapshot rows cannot be deleted';
  v_err := pg_temp.try(format('UPDATE public.giveaway_draws SET winning_ticket = 0 WHERE id = %L', v_draw ->> 'draw_id'));
  ASSERT v_err LIKE 'giveaway_draw_immutable%', 'G7q: the winner cannot change';
  v_err := pg_temp.try(format('DELETE FROM public.giveaway_draws WHERE id = %L', v_draw ->> 'draw_id'));
  ASSERT v_err IS NOT NULL, 'G7q: a draw cannot be deleted';

  -- The participant list is frozen from the first draw on (candidate pending).
  v_err := pg_temp.try(format('SELECT public.admin_recalculate_giveaway(%L)', v_gs));
  ASSERT v_err LIKE 'giveaway_participants_frozen%', format('G7r: no recalculation after the first draw, got %s', v_err);
  v_err := pg_temp.try(format('SELECT public.admin_set_giveaway_participant_exclusion(%L, false, %L)',
    v_p.id, 'Reincorporar después'));
  ASSERT v_err LIKE 'giveaway_participants_frozen%', format('G7r: no exclusion changes after the first draw, got %s', v_err);
  v_err := pg_temp.try(format('SELECT public.admin_set_giveaway_status(%L, ''unpublish'', NULL, NULL)', v_gs));
  ASSERT v_err LIKE 'giveaway_draw_started%', format('G7r: no unpublishing after the first draw, got %s', v_err);
  v_err := pg_temp.try(format('SELECT public.admin_set_giveaway_status(%L, ''cancel'', NULL, %L)', v_gs, 'Cancelar con candidato'));
  ASSERT v_err LIKE 'giveaway_candidate_pending%', format('G7r: no cancelling while a candidate is pending, got %s', v_err);
  v_err := pg_temp.try(format('UPDATE public.giveaways SET ends_at = ends_at + INTERVAL ''1 day'' WHERE id = %L', v_gs));
  ASSERT v_err LIKE 'giveaway_participants_frozen%', 'G7r: dates frozen even for the table owner';
  SELECT updated_at INTO v_upd FROM public.giveaways WHERE id = v_gs;
  v_err := pg_temp.try(format('SELECT public.admin_save_giveaway(%L, %L::jsonb, %L)', v_gs,
    jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(pg_temp.payload('pg-gw-social',
        jsonb_build_object('steps', '[]'::jsonb, 'starts_at', now() - INTERVAL '30 days', 'ends_at', now() - INTERVAL '1 hour')),
      '{sources,krov,enabled}', 'false'), '{purchase,enabled}', 'false'),
      '{sources,instagram,base_entries}', '50'), '{sources,tiktok,base_entries}', '15'), '{title}', '"Cambiado"'),
    v_upd));
  ASSERT v_err LIKE 'giveaway_participants_frozen%', format('G7s: engine changes refused after the draw, got %s', v_err);
  v_err := pg_temp.try(format('SELECT public.admin_save_giveaway(%L, %L::jsonb, %L)', v_gs,
    jsonb_set(jsonb_set(jsonb_set(jsonb_set(pg_temp.payload('pg-gw-social',
        jsonb_build_object('steps', '[]'::jsonb, 'title', 'Título corregido',
                           'starts_at', now() - INTERVAL '30 days', 'ends_at', now() - INTERVAL '1 hour')),
      '{sources,krov,enabled}', 'false'), '{purchase,enabled}', 'false'),
      '{sources,instagram,base_entries}', '5'), '{sources,tiktok,base_entries}', '15'),
    v_upd));
  ASSERT v_err IS NULL, format('G7t: presentation edits stay possible after the draw, got %s', v_err);

  -- The frozen list cannot be edited directly either; the snapshot keeps its hash.
  v_err := pg_temp.try(format(
    'UPDATE public.giveaway_participants SET total_entries = 0, is_eligible = false WHERE giveaway_id = %L', v_gs));
  ASSERT v_err LIKE 'giveaway_participants_frozen%', format('G7u: participants frozen even for the table owner, got %s', v_err);
  v_res := public.admin_get_giveaway_draw(v_gs);
  ASSERT v_res ->> 'snapshot_hash' = v_res ->> 'snapshot_hash_check', 'G7u: snapshot still matches its hash';
  ASSERT v_res ->> 'outcome' = 'pending' AND v_res ->> 'id' = v_draw ->> 'draw_id', 'G7u: current attempt = the pending candidate';
  ASSERT (SELECT sum(entries) FROM public.giveaway_draw_entries WHERE draw_id = (v_draw ->> 'draw_id')::uuid) = 35,
    'G7u: snapshot entries unchanged';

  -- Nothing public while the candidate is being contacted.
  PERFORM pg_temp.act_as_guest();
  SET LOCAL ROLE anon;
  v_res := public.get_public_giveaway('pg-gw-social');
  ASSERT jsonb_typeof(v_res -> 'winner') IS DISTINCT FROM 'object', 'G7v: no candidate is ever public';
  ASSERT v_res ->> 'status' = 'ended', format('G7v: publicly ended (not drawn) while verifying, got %s', v_res ->> 'status');
  RESET ROLE;
  PERFORM pg_temp.act_as(v_admin);
  v_err := pg_temp.try(format('SELECT public.admin_set_giveaway_result_published(%L, true)', v_gs));
  ASSERT v_err LIKE 'giveaway_winner_not_confirmed%', format('G7v: a pending candidate cannot be published, got %s', v_err);

  -- ══ G9. Winner confirmation ══════════════════════════════════════════════
  v_sum := public.admin_get_giveaway_draw_summary(v_gs);
  ASSERT v_sum ->> 'mode' = 'pending' AND NOT (v_sum -> 'checks' ->> 'no_pending_candidate')::boolean,
    'G9a: summary in pending mode';
  ASSERT jsonb_array_length(v_sum -> 'attempts') = 1, 'G9a: one attempt listed';

  PERFORM pg_temp.act_as(v_ana);
  v_err := pg_temp.try(format('SELECT public.admin_reject_giveaway_candidate(%L, %L)', v_draw ->> 'draw_id', 'No respondió'));
  ASSERT v_err LIKE 'giveaway_forbidden%', 'G9b: customers cannot reject';
  v_err := pg_temp.try(format('SELECT public.admin_confirm_giveaway_winner(%L, NULL)', v_draw ->> 'draw_id'));
  ASSERT v_err LIKE 'giveaway_forbidden%', 'G9b: customers cannot confirm';
  PERFORM pg_temp.act_as(v_admin);

  v_err := pg_temp.try(format('SELECT public.admin_reject_giveaway_candidate(%L, %L)', v_draw ->> 'draw_id', ' no '));
  ASSERT v_err LIKE 'giveaway_reason_required%', 'G9c: rejecting needs a reason';

  -- Attempt 1 does not answer.
  SELECT d.winner_identity_key, e.entries INTO v_first_key, v_cnt
    FROM public.giveaway_draws d
    JOIN public.giveaway_draw_entries e ON e.draw_id = d.id AND e.ordinal = d.winner_ordinal
   WHERE d.id = (v_draw ->> 'draw_id')::uuid;
  v_res := public.admin_reject_giveaway_candidate((v_draw ->> 'draw_id')::uuid, '  No respondió en 48 horas  ');
  ASSERT NOT (v_res ->> 'replayed')::boolean, 'G9d: rejected';
  ASSERT (v_res ->> 'remaining_participants')::int = 2 AND (v_res ->> 'remaining_entries')::bigint = 35 - v_cnt,
    'G9d: the pool shrinks by exactly the rejected candidate';
  ASSERT EXISTS (SELECT 1 FROM public.giveaway_draws WHERE id = (v_draw ->> 'draw_id')::uuid AND outcome = 'rejected'
                  AND decided_by = v_admin AND decision_note = 'No respondió en 48 horas'),
    'G9d: who and why are recorded';
  ASSERT EXISTS (SELECT 1 FROM public.giveaway_audit_log WHERE giveaway_id = v_gs AND action = 'draw.reject'
                    AND details ->> 'candidate_identity_key' = v_first_key), 'G9d: rejection audited';
  v_res := public.admin_reject_giveaway_candidate((v_draw ->> 'draw_id')::uuid, 'Otro motivo distinto');
  ASSERT (v_res ->> 'replayed')::boolean, 'G9e: repeating the rejection is a no-op';
  ASSERT (SELECT decision_note FROM public.giveaway_draws WHERE id = (v_draw ->> 'draw_id')::uuid) = 'No respondió en 48 horas',
    'G9e: the first reason stays';
  v_err := pg_temp.try(format('SELECT public.admin_confirm_giveaway_winner(%L, NULL)', v_draw ->> 'draw_id'));
  ASSERT v_err LIKE 'giveaway_candidate_not_pending%', 'G9e: a rejected candidate cannot be confirmed';
  v_err := pg_temp.try(format(
    'UPDATE public.giveaway_draws SET outcome = ''pending'', decided_at = NULL, decided_by = NULL, decision_note = NULL WHERE id = %L',
    v_draw ->> 'draw_id'));
  ASSERT v_err LIKE 'giveaway_draw_immutable%', format('G9e: a rejection cannot be undone, got %s', v_err);
  v_err := pg_temp.try(format('SELECT public.admin_recalculate_giveaway(%L)', v_gs));
  ASSERT v_err LIKE 'giveaway_participants_frozen%', 'G9e: still frozen between attempts';

  -- Redraw: the frozen list minus the rejected candidate.
  v_sum := public.admin_get_giveaway_draw_summary(v_gs);
  ASSERT v_sum ->> 'mode' = 'redraw' AND (v_sum ->> 'rejected_count')::int = 1, 'G9f: redraw mode';
  ASSERT (v_sum ->> 'eligible_participants')::int = 2 AND (v_sum ->> 'eligible_entries')::bigint = 35 - v_cnt,
    'G9f: redraw totals';
  ASSERT v_sum -> 'calculation' ->> 'id' = (SELECT calculation_id::text FROM public.giveaway_draws
                                              WHERE id = (v_draw ->> 'draw_id')::uuid), 'G9f: the same frozen calculation';
  ASSERT NOT (v_sum -> 'top') @> jsonb_build_array(jsonb_build_object('label', v_draw ->> 'winner_public_label')),
    'G9f: the rejected candidate is out of the odds table';
  v_err := pg_temp.try(format('SELECT public.admin_execute_giveaway_draw(%L, %L, 35, 3, gen_random_uuid())',
    v_gs, v_sum -> 'calculation' ->> 'id'));
  ASSERT v_err LIKE 'giveaway_summary_changed%', format('G9f: the old totals are refused, got %s', v_err);
  v_err := pg_temp.try(format('SELECT public.admin_execute_giveaway_draw(%L, %L, %s, 2, gen_random_uuid())',
    v_gs, gen_random_uuid(), 35 - v_cnt));
  ASSERT v_err LIKE 'giveaway_calculation_changed%', 'G9f: must name the frozen calculation';
  -- Attempt 1's request id still returns attempt 1 (never a new draw).
  v_res := public.admin_execute_giveaway_draw(v_gs, (v_sum -> 'calculation' ->> 'id')::uuid, 35, 3, v_req);
  ASSERT (v_res ->> 'replayed')::boolean AND v_res ->> 'draw_id' = v_draw ->> 'draw_id', 'G9f: old request id replays attempt 1';

  v_req := gen_random_uuid();
  v_draw2 := public.admin_execute_giveaway_draw(v_gs, (v_sum -> 'calculation' ->> 'id')::uuid, 35 - v_cnt, 2, v_req);
  ASSERT (v_draw2 ->> 'draw_number')::int = 2 AND v_draw2 ->> 'outcome' = 'pending' AND NOT (v_draw2 ->> 'replayed')::boolean,
    'G9g: attempt 2 is a new pending candidate';
  ASSERT (v_draw2 ->> 'participant_count')::int = 2 AND (v_draw2 ->> 'total_entries')::bigint = 35 - v_cnt,
    'G9g: drawn from the pool';
  ASSERT (SELECT winner_identity_key FROM public.giveaway_draws WHERE id = (v_draw2 ->> 'draw_id')::uuid) <> v_first_key,
    'G9g: a rejected candidate can never win again';
  ASSERT NOT EXISTS (SELECT 1 FROM public.giveaway_draw_entries
                      WHERE draw_id = (v_draw2 ->> 'draw_id')::uuid AND identity_key = v_first_key),
    'G9g: the rejected candidate is not in the new snapshot';
  ASSERT (SELECT min(ticket_from) = 0 AND max(ticket_to) = 35 - v_cnt AND sum(ticket_to - ticket_from) = 35 - v_cnt
            FROM public.giveaway_draw_entries WHERE draw_id = (v_draw2 ->> 'draw_id')::uuid),
    'G9g: re-numbered contiguous ranges';
  ASSERT (SELECT bool_and(e2.entries = e1.entries) AND count(*) = 2
            FROM public.giveaway_draw_entries e2
            JOIN public.giveaway_draw_entries e1
              ON e1.identity_key = e2.identity_key AND e1.draw_id = (v_draw ->> 'draw_id')::uuid
           WHERE e2.draw_id = (v_draw2 ->> 'draw_id')::uuid), 'G9g: entries identical to the frozen list';
  v_res := public.admin_execute_giveaway_draw(v_gs, (v_sum -> 'calculation' ->> 'id')::uuid, 35 - v_cnt, 2, v_req);
  ASSERT (v_res ->> 'replayed')::boolean AND v_res ->> 'draw_id' = v_draw2 ->> 'draw_id', 'G9g: retry returns attempt 2';
  v_res := public.admin_get_giveaway_draw(v_gs);
  ASSERT v_res ->> 'id' = v_draw2 ->> 'draw_id' AND v_res ->> 'snapshot_hash' = v_res ->> 'snapshot_hash_check',
    'G9g: the current attempt is attempt 2 and its hash verifies';

  -- Attempt 2 answers: confirm.
  v_err := pg_temp.try(format('SELECT public.admin_confirm_giveaway_winner(%L, %L)', v_draw2 ->> 'draw_id', repeat('x', 501)));
  ASSERT v_err LIKE 'giveaway_note_too_long%', 'G9h: the note is limited';
  v_res := public.admin_confirm_giveaway_winner((v_draw2 ->> 'draw_id')::uuid, 'Respondió por DM de Instagram');
  ASSERT NOT (v_res ->> 'replayed')::boolean, 'G9h: confirmed';
  ASSERT (SELECT status FROM public.giveaways WHERE id = v_gs) = 'drawn', 'G9h: confirmation finalizes the giveaway';
  ASSERT EXISTS (SELECT 1 FROM public.giveaway_draws WHERE id = (v_draw2 ->> 'draw_id')::uuid AND outcome = 'confirmed'
                  AND decided_by = v_admin AND decision_note = 'Respondió por DM de Instagram'),
    'G9h: who confirmed and how are recorded';
  ASSERT EXISTS (SELECT 1 FROM public.giveaway_audit_log WHERE giveaway_id = v_gs AND action = 'draw.confirm'),
    'G9h: confirmation audited';
  v_res := public.admin_confirm_giveaway_winner((v_draw2 ->> 'draw_id')::uuid, NULL);
  ASSERT (v_res ->> 'replayed')::boolean, 'G9i: repeating the confirmation is a no-op';
  v_err := pg_temp.try(format('SELECT public.admin_reject_giveaway_candidate(%L, %L)', v_draw2 ->> 'draw_id', 'Cambio de opinión'));
  ASSERT v_err LIKE 'giveaway_candidate_not_pending%', 'G9i: a confirmed winner cannot be rejected';
  v_err := pg_temp.try(format(
    'UPDATE public.giveaway_draws SET outcome = ''rejected'', decision_note = ''Cambio de opinión'' WHERE id = %L',
    v_draw2 ->> 'draw_id'));
  ASSERT v_err LIKE 'giveaway_draw_immutable%', format('G9i: not even directly, got %s', v_err);
  v_err := pg_temp.try(format('SELECT public.admin_execute_giveaway_draw(%L, %L, 1, 1, gen_random_uuid())',
    v_gs, v_sum -> 'calculation' ->> 'id'));
  ASSERT v_err LIKE 'giveaway_already_drawn%', 'G9i: no draw after the winner is confirmed';
  v_err := pg_temp.try(format('SELECT public.admin_recalculate_giveaway(%L)', v_gs));
  ASSERT v_err LIKE 'giveaway_locked%', 'G9i: final';
  v_err := pg_temp.try(format('SELECT public.admin_set_giveaway_status(%L, ''cancel'', NULL, %L)', v_gs, 'Cancelar al final'));
  ASSERT v_err LIKE 'giveaway_invalid_transition%', 'G9i: a drawn giveaway cannot be cancelled';

  -- Only the confirmed winner, once published; never contact data.
  PERFORM public.admin_set_giveaway_result_published(v_gs, true);
  PERFORM pg_temp.act_as_guest();
  SET LOCAL ROLE anon;
  v_res := public.get_public_giveaway('pg-gw-social');
  ASSERT v_res -> 'winner' ->> 'label' = v_draw2 ->> 'winner_public_label', 'G9j: the confirmed winner is published';
  ASSERT v_res ->> 'status' = 'drawn', 'G9j: public status drawn';
  ASSERT v_res::text NOT LIKE '%@krov.test%' AND v_res::text NOT LIKE '%winner_contact%'
         AND v_res::text NOT LIKE '%Respondió%', 'G9j: no contact data or admin notes';
  RESET ROLE;
  PERFORM pg_temp.act_as(v_admin);

  -- Everyone rejected: nobody left; cancelling becomes possible.
  v_res := public.admin_save_giveaway(NULL,
    jsonb_set(jsonb_set(jsonb_set(pg_temp.payload('pg-gw-solo', '{"steps":[]}'),
      '{sources,krov,enabled}', 'false'), '{purchase,enabled}', 'false'), '{sources,tiktok,enabled}', 'false'), NULL);
  v_gx := (v_res ->> 'id')::uuid;
  PERFORM public.admin_set_giveaway_status(v_gx, 'publish', NULL, NULL);
  PERFORM public.admin_apply_giveaway_import(pg_temp.import(v_gx, 'instagram', ARRAY['solo']), NULL);
  UPDATE public.giveaways SET starts_at = now() - INTERVAL '30 days', ends_at = now() - INTERVAL '1 hour' WHERE id = v_gx;
  PERFORM public.admin_recalculate_giveaway(v_gx);
  v_sum := public.admin_get_giveaway_draw_summary(v_gx);
  v_res := public.admin_execute_giveaway_draw(v_gx, (v_sum -> 'calculation' ->> 'id')::uuid, 1, 1, gen_random_uuid());
  PERFORM public.admin_reject_giveaway_candidate((v_res ->> 'draw_id')::uuid, 'Cuenta inactiva, sin respuesta');
  v_sum := public.admin_get_giveaway_draw_summary(v_gx);
  ASSERT v_sum ->> 'mode' = 'redraw' AND NOT (v_sum -> 'checks' ->> 'has_participants')::boolean, 'G9k: nobody left';
  v_err := pg_temp.try(format('SELECT public.admin_execute_giveaway_draw(%L, %L, 0, 0, gen_random_uuid())',
    v_gx, v_sum -> 'calculation' ->> 'id'));
  ASSERT v_err LIKE 'giveaway_no_candidates_left%', format('G9k: no candidates left, got %s', v_err);
  v_err := pg_temp.try(format('UPDATE public.giveaways SET status = ''drawn'' WHERE id = %L', v_gx));
  ASSERT v_err LIKE 'giveaway_winner_not_confirmed%', 'G9l: never drawn without a confirmed winner';
  PERFORM public.admin_set_giveaway_status(v_gx, 'cancel', NULL, 'Ningún candidato respondió');
  ASSERT (SELECT status FROM public.giveaways WHERE id = v_gx) = 'cancelled', 'G9l: cancel allowed with no candidate pending';
  ASSERT (SELECT count(*) FROM public.giveaway_draws WHERE giveaway_id = v_gx) = 1, 'G9l: the attempt history stays';

  -- KROV public labels: masked name, or an opted-in username.
  v_p := pg_temp.participant(v_gk, 'krov:' || v_ana);
  ASSERT public.giveaway_public_label(v_p) = 'Ana M.', format('G7x: masked name, got %s', public.giveaway_public_label(v_p));
  UPDATE public.profiles SET username = 'anita', show_in_ranking = true WHERE id = v_ana;
  ASSERT public.giveaway_public_label(pg_temp.participant(v_gk, 'krov:' || v_ana)) = '@anita', 'G7x: opted-in username';
  UPDATE public.profiles SET full_name = NULL, username = NULL WHERE id = v_beto;
  ASSERT public.giveaway_public_label(pg_temp.participant(v_gk, 'krov:' || v_beto)) LIKE 'Cliente KROV #%',
    'G7x: anonymous tag, never the e-mail or the id';

  -- Empty participant set.
  PERFORM pg_temp.act_as(v_admin);
  v_res := public.admin_save_giveaway(NULL,
    jsonb_set(jsonb_set(jsonb_set(pg_temp.payload('pg-gw-empty', '{"steps":[]}'),
      '{sources,krov,enabled}', 'false'), '{purchase,enabled}', 'false'), '{sources,tiktok,enabled}', 'false'), NULL);
  v_ge := (v_res ->> 'id')::uuid;
  PERFORM public.admin_set_giveaway_status(v_ge, 'publish', NULL, NULL);
  PERFORM public.admin_recalculate_giveaway(v_ge);
  UPDATE public.giveaways SET starts_at = now() - INTERVAL '30 days', ends_at = now() - INTERVAL '1 hour' WHERE id = v_ge;
  PERFORM public.admin_recalculate_giveaway(v_ge);
  v_sum := public.admin_get_giveaway_draw_summary(v_ge);
  v_err := pg_temp.try(format('SELECT public.admin_execute_giveaway_draw(%L, %L, 0, 0, gen_random_uuid())',
    v_ge, v_sum -> 'calculation' ->> 'id'));
  ASSERT v_err LIKE 'giveaway_no_participants%', format('G7y: empty set refused, got %s', v_err);

  -- Cancel needs a reason, and is final.
  v_err := pg_temp.try(format('SELECT public.admin_set_giveaway_status(%L, ''cancel'', NULL, NULL)', v_ge));
  ASSERT v_err LIKE 'giveaway_reason_required%', 'G3h: cancel needs a reason';
  PERFORM public.admin_set_giveaway_status(v_ge, 'cancel', NULL, 'Sin participantes suficientes');
  v_err := pg_temp.try(format('SELECT public.admin_set_giveaway_status(%L, ''publish'', NULL, NULL)', v_ge));
  ASSERT v_err LIKE 'giveaway_invalid_transition%', 'G3h: a cancelled giveaway stays cancelled';

  -- ══ G8. Unbiased ticket vectors ══════════════════════════════════════════
  ASSERT public.giveaway_ticket_from_bytes('\x000000000000'::bytea, 3) = 0, 'G8a: 0 mod 3';
  ASSERT public.giveaway_ticket_from_bytes('\x000000000005'::bytea, 3) = 2, 'G8a: 5 mod 3';
  -- 2^48 mod 3 = 1 -> limit = 2^48 - 1: the single top value is rejected.
  ASSERT public.giveaway_ticket_from_bytes('\xffffffffffff'::bytea, 3) IS NULL, 'G8b: top value rejected (no bias)';
  ASSERT public.giveaway_ticket_from_bytes('\xfffffffffffe'::bytea, 3) = 2, 'G8b: largest accepted value';
  ASSERT public.giveaway_ticket_from_bytes('\xffffffffffff'::bytea, 1) = 0, 'G8c: total 1 never rejects';
  ASSERT public.giveaway_ticket_from_bytes('\xffffffffffff'::bytea, 281474976710656) = 281474976710655,
    'G8c: total 2^48 is the identity';
  v_err := pg_temp.try('SELECT public.giveaway_ticket_from_bytes(''\x0000''::bytea, 3)');
  ASSERT v_err LIKE 'giveaway_rng_failure%', 'G8d: wrong sample width refused';
  v_err := pg_temp.try('SELECT public.giveaway_ticket_from_bytes(''\x000000000000''::bytea, 0)');
  ASSERT v_err LIKE 'giveaway_too_many_entries%', 'G8d: total 0 refused';
  ASSERT length(extensions.gen_random_bytes(6)) = 6, 'G8e: CSPRNG available';
END $$;

SELECT 'ALL GIVEAWAY TESTS PASSED' AS result;

ROLLBACK;
