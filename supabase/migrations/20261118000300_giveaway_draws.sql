-- ============================================================================
-- 20261118000300_giveaway_draws.sql
-- Sorteos (giveaways), part 3 of 3: the weighted draw, its immutable snapshot,
-- result publication and the PUBLIC read API.
--
-- THE DRAW (admin_execute_giveaway_draw) — one transaction, serialized by a
-- row lock on the giveaway:
--   1. lock the giveaway (FOR UPDATE) — concurrent draws, imports,
--      recalculations and exclusions on it queue behind this one;
--   2. replay: a draw already exists -> the SAME draw is returned when the
--      request id matches (double click / retry), otherwise refused. A
--      UNIQUE (giveaway_id, draw_number) makes a second winner impossible;
--   3. prerequisites: published, ends_at reached, no open import preview,
--      the admin's calculation is the latest one, its config version and
--      snapshots are current, AND re-running the engine right now yields the
--      same result hash (nothing drifted since the admin's summary);
--   4. snapshot = active, eligible, NOT excluded participants with > 0
--      entries, in identity_key order; each gets the half-open ticket range
--      [ticket_from, ticket_to). Totals must equal what the admin confirmed;
--   5. ticket = uniform integer in [0, total) from pgcrypto's CSPRNG
--      (gen_random_bytes), by REJECTION SAMPLING over 48-bit samples — no
--      modulo bias; every single entry is one equally likely ticket;
--   6. winner = the snapshot row whose range holds the ticket;
--   7. draw + snapshot rows written, giveaway -> 'drawn'. Snapshot rows can
--      never be updated or deleted; a draw row only accepts the publication
--      flag. Later changes to profiles, XP, orders, ranks, imports or the
--      configuration cannot touch it.
--
-- PRIVACY: public labels are frozen at draw time: social = "@username";
-- KROV = "@username" only if the customer made it public (ranking / public
-- profile), else "Nombre I." from full_name, else "Cliente KROV #<tag>".
-- E-mails never leave admin-only tables / RPCs.
--
-- PUBLIC API (SECURITY DEFINER, STABLE, granted to anon + authenticated):
--   get_public_giveaways(p_active_only)  visible giveaways, safe fields only
--   get_public_giveaway(p_slug)           one visible giveaway with its rules
--
-- Depends on: 20261118000100, 20261118000200, pgcrypto (Supabase: schema
-- `extensions`). Error contract: lib/giveaways/errors.ts. Idempotent.
-- ============================================================================

BEGIN;

DO $$
BEGIN
  IF to_regclass('public.giveaway_participants') IS NULL THEN
    RAISE EXCEPTION 'Apply 20261118000200_giveaway_participants.sql first.';
  END IF;
END $$;

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;


-- ────────────────────────────────────────────────────────────────────────────
-- 1. Draws and their snapshot
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.giveaway_draws (
  id                    UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  giveaway_id           UUID        NOT NULL REFERENCES public.giveaways(id) ON DELETE RESTRICT,
  -- Always 1 today. Kept so an approved alternate-winner policy can add draw 2
  -- without touching draw 1; no such policy exists yet.
  draw_number           INTEGER     NOT NULL DEFAULT 1 CHECK (draw_number = 1),
  calculation_id        UUID        NOT NULL REFERENCES public.giveaway_calculations(id) ON DELETE RESTRICT,
  calculation_hash      TEXT        NOT NULL,
  config_version        INTEGER     NOT NULL,
  request_id            UUID        NOT NULL UNIQUE,
  total_entries         BIGINT      NOT NULL CHECK (total_entries > 0),
  participant_count     INTEGER     NOT NULL CHECK (participant_count > 0),
  snapshot_hash         TEXT        NOT NULL,
  random_source         TEXT        NOT NULL,
  random_sample_hex     TEXT        NOT NULL,
  rejected_samples      INTEGER     NOT NULL DEFAULT 0,
  winning_ticket        BIGINT      NOT NULL,
  winner_ordinal        INTEGER     NOT NULL,
  winner_participant_id UUID        NOT NULL REFERENCES public.giveaway_participants(id) ON DELETE RESTRICT,
  winner_identity_key   TEXT        NOT NULL,
  winner_source         TEXT        NOT NULL,
  winner_public_label   TEXT        NOT NULL,
  -- Admin-only contact details at draw time (to reach the winner).
  winner_contact        JSONB       NOT NULL DEFAULT '{}'::jsonb,
  executed_by           UUID        REFERENCES public.profiles(id) ON DELETE SET NULL,
  executed_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  result_published_at   TIMESTAMPTZ,
  result_published_by   UUID        REFERENCES public.profiles(id) ON DELETE SET NULL,
  UNIQUE (giveaway_id, draw_number),
  CONSTRAINT giveaway_draws_ticket_range CHECK (winning_ticket >= 0 AND winning_ticket < total_entries)
);

CREATE TABLE IF NOT EXISTS public.giveaway_draw_entries (
  draw_id        UUID    NOT NULL REFERENCES public.giveaway_draws(id) ON DELETE RESTRICT,
  ordinal        INTEGER NOT NULL CHECK (ordinal >= 1),
  participant_id UUID    NOT NULL,
  identity_key   TEXT    NOT NULL,
  source         TEXT    NOT NULL,
  public_label   TEXT    NOT NULL,
  entries        INTEGER NOT NULL CHECK (entries > 0),
  ticket_from    BIGINT  NOT NULL CHECK (ticket_from >= 0),
  ticket_to      BIGINT  NOT NULL,
  PRIMARY KEY (draw_id, ordinal),
  UNIQUE (draw_id, participant_id),
  UNIQUE (draw_id, identity_key),
  CONSTRAINT giveaway_draw_entries_range CHECK (ticket_to - ticket_from = entries)
);

-- ── Immutability ────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.giveaway_draw_entries_immutable()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'giveaway_draw_immutable';
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_giveaway_draw_entries_immutable ON public.giveaway_draw_entries;
CREATE TRIGGER trg_giveaway_draw_entries_immutable
  BEFORE UPDATE OR DELETE ON public.giveaway_draw_entries
  FOR EACH ROW EXECUTE FUNCTION public.giveaway_draw_entries_immutable();
DROP TRIGGER IF EXISTS trg_giveaway_draw_entries_no_truncate ON public.giveaway_draw_entries;
CREATE TRIGGER trg_giveaway_draw_entries_no_truncate
  BEFORE TRUNCATE ON public.giveaway_draw_entries
  FOR EACH STATEMENT EXECUTE FUNCTION public.giveaway_draw_entries_immutable();

-- A draw row accepts exactly one kind of change: publishing / unpublishing
-- its result. Everything that defines the outcome is frozen.
CREATE OR REPLACE FUNCTION public.giveaway_draws_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'giveaway_draw_immutable';
  END IF;
  IF (to_jsonb(NEW) - 'result_published_at' - 'result_published_by')
     IS DISTINCT FROM (to_jsonb(OLD) - 'result_published_at' - 'result_published_by') THEN
    RAISE EXCEPTION 'giveaway_draw_immutable';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_giveaway_draws_guard ON public.giveaway_draws;
CREATE TRIGGER trg_giveaway_draws_guard
  BEFORE UPDATE OR DELETE ON public.giveaway_draws
  FOR EACH ROW EXECUTE FUNCTION public.giveaway_draws_guard();
DROP TRIGGER IF EXISTS trg_giveaway_draws_no_truncate ON public.giveaway_draws;
CREATE TRIGGER trg_giveaway_draws_no_truncate
  BEFORE TRUNCATE ON public.giveaway_draws
  FOR EACH STATEMENT EXECUTE FUNCTION public.giveaway_draws_guard();

REVOKE ALL ON FUNCTION public.giveaway_draw_entries_immutable() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.giveaway_draws_guard() FROM PUBLIC, anon, authenticated;

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['giveaway_draws', 'giveaway_draw_entries'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS "Giveaways: admins read" ON public.%I', t);
    EXECUTE format('CREATE POLICY "Giveaways: admins read" ON public.%I FOR SELECT USING (public.is_admin())', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon', t);
    EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.%I FROM authenticated', t);
    EXECUTE format('GRANT SELECT ON public.%I TO authenticated', t);
    EXECUTE format('GRANT ALL ON public.%I TO service_role', t);
  END LOOP;
END $$;


-- ────────────────────────────────────────────────────────────────────────────
-- 2. Unbiased ticket from random bytes (pure; deterministic for tests)
-- ────────────────────────────────────────────────────────────────────────────
-- p_bytes: exactly 6 bytes = a uniform integer x in [0, 2^48).
-- Returns x mod total when x < limit, where limit is the largest multiple of
-- total that fits in 2^48; returns NULL ("reject, draw again") otherwise. Every
-- accepted residue therefore has exactly limit/total preimages: uniform.
-- Mirrors lib/giveaways/weightedDraw.ts (ticketFromSample).
CREATE OR REPLACE FUNCTION public.giveaway_ticket_from_bytes(p_bytes BYTEA, p_total BIGINT)
RETURNS BIGINT
LANGUAGE plpgsql IMMUTABLE STRICT
SET search_path = public, pg_temp
AS $$
DECLARE
  v_range CONSTANT BIGINT := 281474976710656;  -- 2^48
  v_x     BIGINT;
  v_limit BIGINT;
BEGIN
  IF length(p_bytes) <> 6 THEN
    RAISE EXCEPTION 'giveaway_rng_failure';
  END IF;
  IF p_total < 1 OR p_total > v_range THEN
    RAISE EXCEPTION 'giveaway_too_many_entries';
  END IF;
  v_x := ('x' || encode(p_bytes, 'hex'))::bit(48)::bigint;
  v_limit := v_range - (v_range % p_total);
  IF v_x >= v_limit THEN
    RETURN NULL;
  END IF;
  RETURN v_x % p_total;
END;
$$;

REVOKE ALL ON FUNCTION public.giveaway_ticket_from_bytes(BYTEA, BIGINT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.giveaway_ticket_from_bytes(BYTEA, BIGINT) TO service_role;


-- ────────────────────────────────────────────────────────────────────────────
-- 3. Public label of a participant (frozen into the snapshot)
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.giveaway_public_label(p_participant public.giveaway_participants)
RETURNS TEXT
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT CASE
    WHEN p_participant.source <> 'krov' THEN '@' || COALESCE(p_participant.username, p_participant.normalized_username)
    ELSE COALESCE(
      (SELECT '@' || pr.username FROM public.profiles pr
        WHERE pr.id = p_participant.user_id AND pr.username IS NOT NULL
          AND (pr.show_in_ranking OR pr.is_profile_public)),
      (SELECT initcap(split_part(btrim(pr.full_name), ' ', 1))
              || CASE WHEN split_part(btrim(pr.full_name), ' ', 2) <> ''
                      THEN ' ' || upper(left(split_part(btrim(pr.full_name), ' ', 2), 1)) || '.'
                      ELSE '' END
         FROM public.profiles pr
        WHERE pr.id = p_participant.user_id AND NULLIF(btrim(pr.full_name), '') IS NOT NULL),
      'Cliente KROV #' || upper(left(md5(p_participant.identity_key || ':' || p_participant.giveaway_id::text), 6))
    )
  END;
$$;

REVOKE ALL ON FUNCTION public.giveaway_public_label(public.giveaway_participants) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.giveaway_public_label(public.giveaway_participants) TO service_role;


-- ────────────────────────────────────────────────────────────────────────────
-- 4. Draw summary (what the admin confirms)
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_get_giveaway_draw_summary(p_giveaway_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_g       public.giveaways%ROWTYPE;
  v_calc    public.giveaway_calculations%ROWTYPE;
  v_draw    public.giveaway_draws%ROWTYPE;
  v_ig      UUID;
  v_tt      UUID;
  v_pending INTEGER;
  v_entries BIGINT;
  v_count   INTEGER;
  v_top     JSONB;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'giveaway_forbidden';
  END IF;
  SELECT * INTO v_g FROM public.giveaways WHERE id = p_giveaway_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'giveaway_not_found';
  END IF;

  SELECT * INTO v_draw FROM public.giveaway_draws WHERE giveaway_id = v_g.id AND draw_number = 1;
  SELECT * INTO v_calc FROM public.giveaway_calculations WHERE giveaway_id = v_g.id ORDER BY seq DESC LIMIT 1;
  v_ig := public.giveaway_active_batch(v_g.id, 'instagram');
  v_tt := public.giveaway_active_batch(v_g.id, 'tiktok');
  SELECT count(*) INTO v_pending FROM public.giveaway_import_batches
   WHERE giveaway_id = v_g.id AND status IN ('staging', 'previewed');

  SELECT COALESCE(sum(p.total_entries), 0), count(*)
    INTO v_entries, v_count
    FROM public.giveaway_participants p
   WHERE p.giveaway_id = v_g.id AND p.last_calculation_id = v_calc.id
     AND p.is_active AND p.is_eligible AND p.excluded_at IS NULL AND p.total_entries > 0;

  SELECT COALESCE(jsonb_agg(t), '[]'::jsonb) INTO v_top FROM (
    SELECT p.source, public.giveaway_public_label(p) AS label, p.total_entries AS entries,
           round(100.0 * p.total_entries / NULLIF(v_entries, 0), 2) AS probability_pct
      FROM public.giveaway_participants p
     WHERE p.giveaway_id = v_g.id AND p.last_calculation_id = v_calc.id
       AND p.is_active AND p.is_eligible AND p.excluded_at IS NULL AND p.total_entries > 0
     ORDER BY p.total_entries DESC, p.identity_key
     LIMIT 10) t;

  RETURN jsonb_build_object(
    'giveaway', jsonb_build_object(
      'id', v_g.id, 'title', v_g.title, 'status', v_g.status, 'ends_at', v_g.ends_at,
      'config_version', v_g.config_version,
      'effective_status', public.giveaway_effective_status(v_g.status, v_g.starts_at, v_g.ends_at, now())),
    'checks', jsonb_build_object(
      'published', v_g.status = 'published',
      'ended', now() >= v_g.ends_at,
      'has_calculation', v_calc.id IS NOT NULL,
      'config_current', v_calc.id IS NOT NULL AND v_calc.config_version = v_g.config_version,
      'imports_current', v_calc.id IS NOT NULL AND v_calc.instagram_batch_id IS NOT DISTINCT FROM v_ig
                         AND v_calc.tiktok_batch_id IS NOT DISTINCT FROM v_tt,
      'no_pending_imports', v_pending = 0,
      'has_participants', v_count > 0),
    'calculation', CASE WHEN v_calc.id IS NULL THEN NULL ELSE jsonb_build_object(
      'id', v_calc.id, 'calculated_at', v_calc.calculated_at, 'last_confirmed_at', v_calc.last_confirmed_at) END,
    'eligible_participants', v_count,
    'eligible_entries', v_entries,
    'top', v_top,
    'draw', CASE WHEN v_draw.id IS NULL THEN NULL ELSE jsonb_build_object(
      'id', v_draw.id, 'executed_at', v_draw.executed_at, 'winner_public_label', v_draw.winner_public_label,
      'winner_source', v_draw.winner_source, 'result_published_at', v_draw.result_published_at) END
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_get_giveaway_draw_summary(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_get_giveaway_draw_summary(UUID) TO authenticated, service_role;


-- ────────────────────────────────────────────────────────────────────────────
-- 5. admin_execute_giveaway_draw
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.giveaway_draw_result(p_draw public.giveaway_draws, p_replayed BOOLEAN)
RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT jsonb_build_object(
    'draw_id', p_draw.id, 'giveaway_id', p_draw.giveaway_id, 'replayed', p_replayed,
    'executed_at', p_draw.executed_at, 'total_entries', p_draw.total_entries,
    'participant_count', p_draw.participant_count, 'winning_ticket', p_draw.winning_ticket,
    'winner_ordinal', p_draw.winner_ordinal, 'winner_source', p_draw.winner_source,
    'winner_public_label', p_draw.winner_public_label, 'snapshot_hash', p_draw.snapshot_hash);
$$;

REVOKE ALL ON FUNCTION public.giveaway_draw_result(public.giveaway_draws, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.giveaway_draw_result(public.giveaway_draws, BOOLEAN) TO service_role;

CREATE OR REPLACE FUNCTION public.admin_execute_giveaway_draw(
  p_giveaway_id           UUID,
  p_calculation_id        UUID,
  p_expected_entries      BIGINT,
  p_expected_participants INTEGER,
  p_request_id            UUID
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor    UUID := auth.uid();
  v_g        public.giveaways%ROWTYPE;
  v_existing public.giveaway_draws%ROWTYPE;
  v_calc     public.giveaway_calculations%ROWTYPE;
  v_hash     TEXT;
  v_total    BIGINT;
  v_count    INTEGER;
  v_bytes    BYTEA;
  v_ticket   BIGINT;
  v_rejected INTEGER := 0;
  v_winner   RECORD;
  v_snapshot TEXT;
  v_draw_id  UUID := gen_random_uuid();
  v_draw     public.giveaway_draws%ROWTYPE;
  v_contact  JSONB;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'giveaway_forbidden';
  END IF;
  IF p_request_id IS NULL OR p_calculation_id IS NULL THEN
    RAISE EXCEPTION 'giveaway_invalid_payload';
  END IF;

  SELECT * INTO v_g FROM public.giveaways WHERE id = p_giveaway_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'giveaway_not_found';
  END IF;

  SELECT * INTO v_existing FROM public.giveaway_draws WHERE giveaway_id = v_g.id AND draw_number = 1;
  IF FOUND THEN
    IF v_existing.request_id = p_request_id THEN
      RETURN public.giveaway_draw_result(v_existing, true);
    END IF;
    RAISE EXCEPTION 'giveaway_already_drawn';
  END IF;

  IF v_g.status <> 'published' THEN
    RAISE EXCEPTION 'giveaway_not_drawable';
  END IF;
  IF now() < v_g.ends_at THEN
    RAISE EXCEPTION 'giveaway_not_ended';
  END IF;
  IF EXISTS (SELECT 1 FROM public.giveaway_import_batches
              WHERE giveaway_id = v_g.id AND status IN ('staging', 'previewed')) THEN
    RAISE EXCEPTION 'giveaway_pending_imports';
  END IF;

  SELECT * INTO v_calc FROM public.giveaway_calculations WHERE giveaway_id = v_g.id ORDER BY seq DESC LIMIT 1;
  IF v_calc.id IS NULL OR v_calc.id <> p_calculation_id THEN
    RAISE EXCEPTION 'giveaway_calculation_changed';
  END IF;
  IF v_calc.config_version <> v_g.config_version
     OR v_calc.instagram_batch_id IS DISTINCT FROM public.giveaway_active_batch(v_g.id, 'instagram')
     OR v_calc.tiktok_batch_id IS DISTINCT FROM public.giveaway_active_batch(v_g.id, 'tiktok') THEN
    RAISE EXCEPTION 'giveaway_calculation_stale';
  END IF;
  -- The data may have moved since (an order refunded, an account suspended):
  -- the engine must still produce exactly the confirmed calculation.
  v_hash := public.giveaway_compute_result(v_g.id);
  IF v_hash <> v_calc.result_hash THEN
    RAISE EXCEPTION 'giveaway_calculation_stale';
  END IF;

  -- ── Snapshot ─────────────────────────────────────────────────────────────
  CREATE TEMP TABLE IF NOT EXISTS giveaway_draw_snapshot (
    ordinal INTEGER PRIMARY KEY, participant_id UUID, identity_key TEXT, source TEXT,
    public_label TEXT, entries INTEGER, ticket_from BIGINT, ticket_to BIGINT
  ) ON COMMIT DROP;
  TRUNCATE pg_temp.giveaway_draw_snapshot;

  INSERT INTO pg_temp.giveaway_draw_snapshot
  SELECT row_number() OVER w,
         p.id, p.identity_key, p.source, public.giveaway_public_label(p), p.total_entries,
         COALESCE(sum(p.total_entries) OVER (w ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0),
         sum(p.total_entries) OVER (w ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)
    FROM public.giveaway_participants p
   WHERE p.giveaway_id = v_g.id
     AND p.last_calculation_id = v_calc.id
     AND p.is_active
     AND p.is_eligible
     AND p.excluded_at IS NULL
     AND p.total_entries > 0
  WINDOW w AS (ORDER BY p.identity_key);

  SELECT COALESCE(max(ticket_to), 0), count(*) INTO v_total, v_count FROM pg_temp.giveaway_draw_snapshot;
  IF v_count = 0 OR v_total = 0 THEN
    RAISE EXCEPTION 'giveaway_no_participants';
  END IF;
  IF v_total IS DISTINCT FROM p_expected_entries OR v_count IS DISTINCT FROM p_expected_participants THEN
    RAISE EXCEPTION 'giveaway_summary_changed';
  END IF;

  -- ── Ticket: CSPRNG + rejection sampling ──────────────────────────────────
  LOOP
    v_bytes := extensions.gen_random_bytes(6);
    v_ticket := public.giveaway_ticket_from_bytes(v_bytes, v_total);
    EXIT WHEN v_ticket IS NOT NULL;
    v_rejected := v_rejected + 1;
    IF v_rejected > 64 THEN
      RAISE EXCEPTION 'giveaway_rng_failure';
    END IF;
  END LOOP;

  SELECT * INTO v_winner FROM pg_temp.giveaway_draw_snapshot
   WHERE ticket_from <= v_ticket AND v_ticket < ticket_to;

  SELECT encode(sha256(convert_to(
           string_agg(ordinal || '|' || identity_key || '|' || entries || '|' || ticket_from || '|' || ticket_to,
                      E'\n' ORDER BY ordinal), 'UTF8')), 'hex')
    INTO v_snapshot FROM pg_temp.giveaway_draw_snapshot;

  SELECT CASE WHEN p.source = 'krov' THEN jsonb_strip_nulls(jsonb_build_object(
                'email', (SELECT u.email FROM auth.users u WHERE u.id = p.user_id),
                'full_name', (SELECT pr.full_name FROM public.profiles pr WHERE pr.id = p.user_id),
                'phone', (SELECT pr.phone FROM public.profiles pr WHERE pr.id = p.user_id),
                'user_id', p.user_id))
              ELSE jsonb_strip_nulls(jsonb_build_object('username', p.username, 'profile_url', p.profile_url))
         END
    INTO v_contact
    FROM public.giveaway_participants p WHERE p.id = v_winner.participant_id;

  INSERT INTO public.giveaway_draws (
    id, giveaway_id, draw_number, calculation_id, calculation_hash, config_version, request_id,
    total_entries, participant_count, snapshot_hash, random_source, random_sample_hex, rejected_samples,
    winning_ticket, winner_ordinal, winner_participant_id, winner_identity_key, winner_source,
    winner_public_label, winner_contact, executed_by
  ) VALUES (
    v_draw_id, v_g.id, 1, v_calc.id, v_calc.result_hash, v_g.config_version, p_request_id,
    v_total, v_count, v_snapshot, 'pgcrypto.gen_random_bytes(6) + rejection sampling',
    encode(v_bytes, 'hex'), v_rejected,
    v_ticket, v_winner.ordinal, v_winner.participant_id, v_winner.identity_key, v_winner.source,
    v_winner.public_label, COALESCE(v_contact, '{}'::jsonb), v_actor
  );

  INSERT INTO public.giveaway_draw_entries (
    draw_id, ordinal, participant_id, identity_key, source, public_label, entries, ticket_from, ticket_to)
  SELECT v_draw_id, ordinal, participant_id, identity_key, source, public_label, entries, ticket_from, ticket_to
    FROM pg_temp.giveaway_draw_snapshot;

  UPDATE public.giveaways SET status = 'drawn', updated_by = v_actor, updated_at = clock_timestamp()
   WHERE id = v_g.id;

  INSERT INTO public.giveaway_audit_log (giveaway_id, actor_id, action, details)
  VALUES (v_g.id, v_actor, 'draw.execute',
          jsonb_build_object('draw_id', v_draw_id, 'calculation_id', v_calc.id,
                             'total_entries', v_total, 'participants', v_count,
                             'winning_ticket', v_ticket, 'winner_identity_key', v_winner.identity_key,
                             'snapshot_hash', v_snapshot));

  SELECT * INTO v_draw FROM public.giveaway_draws WHERE id = v_draw_id;
  RETURN public.giveaway_draw_result(v_draw, false);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_execute_giveaway_draw(UUID, UUID, BIGINT, INTEGER, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_execute_giveaway_draw(UUID, UUID, BIGINT, INTEGER, UUID) TO authenticated, service_role;


-- ────────────────────────────────────────────────────────────────────────────
-- 6. Result: admin detail + publication
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_get_giveaway_draw(p_giveaway_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_draw public.giveaway_draws%ROWTYPE;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'giveaway_forbidden';
  END IF;
  SELECT * INTO v_draw FROM public.giveaway_draws WHERE giveaway_id = p_giveaway_id AND draw_number = 1;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  RETURN to_jsonb(v_draw) || jsonb_build_object(
    'executed_by_name', (SELECT pr.full_name FROM public.profiles pr WHERE pr.id = v_draw.executed_by),
    'winner_entries', (SELECT e.entries FROM public.giveaway_draw_entries e
                        WHERE e.draw_id = v_draw.id AND e.ordinal = v_draw.winner_ordinal),
    'winner_ticket_from', (SELECT e.ticket_from FROM public.giveaway_draw_entries e
                            WHERE e.draw_id = v_draw.id AND e.ordinal = v_draw.winner_ordinal),
    'winner_ticket_to', (SELECT e.ticket_to FROM public.giveaway_draw_entries e
                          WHERE e.draw_id = v_draw.id AND e.ordinal = v_draw.winner_ordinal),
    -- Recomputed from the stored rows: must equal snapshot_hash.
    'snapshot_hash_check', (SELECT encode(sha256(convert_to(
                               string_agg(e.ordinal || '|' || e.identity_key || '|' || e.entries || '|'
                                          || e.ticket_from || '|' || e.ticket_to, E'\n' ORDER BY e.ordinal), 'UTF8')), 'hex')
                              FROM public.giveaway_draw_entries e WHERE e.draw_id = v_draw.id)
  );
END;
$$;

-- The frozen snapshot, paginated (audit / CSV).
CREATE OR REPLACE FUNCTION public.admin_list_giveaway_draw_entries(
  p_draw_id UUID,
  p_limit   INTEGER DEFAULT 1000,
  p_offset  INTEGER DEFAULT 0
) RETURNS TABLE (
  ordinal INTEGER, identity_key TEXT, source TEXT, public_label TEXT,
  entries INTEGER, ticket_from BIGINT, ticket_to BIGINT, total_count BIGINT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'giveaway_forbidden';
  END IF;
  RETURN QUERY
  SELECT e.ordinal, e.identity_key, e.source, e.public_label, e.entries, e.ticket_from, e.ticket_to,
         count(*) OVER ()
    FROM public.giveaway_draw_entries e
   WHERE e.draw_id = p_draw_id
   ORDER BY e.ordinal
   LIMIT LEAST(GREATEST(COALESCE(p_limit, 1000), 1), 1000) OFFSET GREATEST(COALESCE(p_offset, 0), 0);
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_set_giveaway_result_published(
  p_giveaway_id UUID,
  p_published   BOOLEAN
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor UUID := auth.uid();
  v_draw  public.giveaway_draws%ROWTYPE;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'giveaway_forbidden';
  END IF;
  IF p_published IS NULL THEN
    RAISE EXCEPTION 'giveaway_invalid_payload';
  END IF;
  SELECT * INTO v_draw FROM public.giveaway_draws
   WHERE giveaway_id = p_giveaway_id AND draw_number = 1 FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'giveaway_not_drawn';
  END IF;
  UPDATE public.giveaway_draws
     SET result_published_at = CASE WHEN p_published THEN COALESCE(result_published_at, now()) END,
         result_published_by = CASE WHEN p_published THEN COALESCE(result_published_by, v_actor) END
   WHERE id = v_draw.id;
  INSERT INTO public.giveaway_audit_log (giveaway_id, actor_id, action, details)
  VALUES (p_giveaway_id, v_actor, CASE WHEN p_published THEN 'draw.publish' ELSE 'draw.unpublish' END,
          jsonb_build_object('draw_id', v_draw.id));
  RETURN jsonb_build_object('draw_id', v_draw.id, 'published', p_published);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_get_giveaway_draw(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_list_giveaway_draw_entries(UUID, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_set_giveaway_result_published(UUID, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_get_giveaway_draw(UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_list_giveaway_draw_entries(UUID, INTEGER, INTEGER) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_set_giveaway_result_published(UUID, BOOLEAN) TO authenticated, service_role;


-- ────────────────────────────────────────────────────────────────────────────
-- 7. Public read API — safe fields only, visible giveaways only
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.giveaway_public_card(p_g public.giveaways, p_now TIMESTAMPTZ)
RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT jsonb_build_object(
    'id', p_g.id,
    'slug', p_g.slug,
    'title', p_g.title,
    'short_description', p_g.short_description,
    'card_image_url', p_g.card_image_url,
    'cover_image_url', p_g.cover_image_url,
    'prize_title', p_g.prize_title,
    'prize_value_crc', p_g.prize_value_crc,
    'starts_at', p_g.starts_at,
    'ends_at', p_g.ends_at,
    'status', public.giveaway_effective_status(p_g.status, p_g.starts_at, p_g.ends_at, p_now),
    'audience', p_g.audience,
    'eligible_ranks', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('level', l.level_number, 'name', l.name) ORDER BY l.level_number)
        FROM public.giveaway_eligible_levels el JOIN public.levels l ON l.level_number = el.level_number
       WHERE el.giveaway_id = p_g.id), '[]'::jsonb),
    'display_order', p_g.display_order,
    'sources', COALESCE((
      SELECT jsonb_agg(s.source ORDER BY s.source) FROM public.giveaway_source_configs s
       WHERE s.giveaway_id = p_g.id AND s.enabled), '[]'::jsonb),
    'winner', (
      SELECT jsonb_build_object('label', d.winner_public_label, 'source', d.winner_source,
                                'drawn_at', d.executed_at)
        FROM public.giveaway_draws d
       WHERE d.giveaway_id = p_g.id AND d.draw_number = 1 AND d.result_published_at IS NOT NULL)
  );
$$;

REVOKE ALL ON FUNCTION public.giveaway_public_card(public.giveaways, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.giveaway_public_card(public.giveaways, TIMESTAMPTZ) TO service_role;

CREATE OR REPLACE FUNCTION public.get_public_giveaways(p_active_only BOOLEAN DEFAULT false)
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(jsonb_agg(public.giveaway_public_card(g, now())
                            ORDER BY g.display_order, g.ends_at, g.id), '[]'::jsonb)
    FROM public.giveaways g
   WHERE public.giveaway_is_public(g.status, g.published_at, now())
     AND (NOT COALESCE(p_active_only, false)
          OR public.giveaway_effective_status(g.status, g.starts_at, g.ends_at, now()) = 'active');
$$;

CREATE OR REPLACE FUNCTION public.get_public_giveaway(p_slug TEXT)
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT public.giveaway_public_card(g, now()) || jsonb_build_object(
    'description', g.description,
    'prize_description', g.prize_description,
    'terms', g.terms,
    'require_verified_email', g.require_verified_email,
    'cancelled', g.status = 'cancelled',
    'source_rules', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('source', s.source, 'base_entries', s.base_entries) ORDER BY s.source)
        FROM public.giveaway_source_configs s WHERE s.giveaway_id = g.id AND s.enabled), '[]'::jsonb),
    'purchase_rule', (
      SELECT jsonb_build_object(
        'metric', r.metric, 'period', r.period, 'period_from', r.period_from, 'period_to', r.period_to,
        'eligible_statuses', to_jsonb(r.eligible_statuses), 'count_wholesale_orders', r.count_wholesale_orders,
        'max_entries', r.max_entries,
        'tiers', COALESCE((
          SELECT jsonb_agg(jsonb_build_object('min_value', t.min_value, 'entries', t.entries) ORDER BY t.min_value)
            FROM public.giveaway_purchase_tiers t WHERE t.giveaway_id = g.id), '[]'::jsonb))
        FROM public.giveaway_purchase_rules r WHERE r.giveaway_id = g.id AND r.enabled),
    'steps', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'title', st.title, 'description', st.description, 'image_url', st.image_url,
               'is_required', st.is_required, 'validation_method', st.validation_method)
             ORDER BY st.position)
        FROM public.giveaway_steps st WHERE st.giveaway_id = g.id), '[]'::jsonb)
  )
    FROM public.giveaways g
   WHERE g.slug = p_slug
     AND public.giveaway_is_public(g.status, g.published_at, now());
$$;

REVOKE ALL ON FUNCTION public.get_public_giveaways(BOOLEAN) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_public_giveaway(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_public_giveaways(BOOLEAN) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_public_giveaway(TEXT) TO anon, authenticated, service_role;

COMMIT;


-- ============================================================================
-- VERIFICATION (read-only)
-- ============================================================================
-- 1. pgcrypto's CSPRNG is reachable:
--   SELECT length(extensions.gen_random_bytes(6)) = 6 AS ok;
--
-- 2. The unbiased ticket helper (expected: 0, 2, NULL):
--   SELECT public.giveaway_ticket_from_bytes('\x000000000000'::bytea, 3),
--          public.giveaway_ticket_from_bytes('\x000000000005'::bytea, 3),
--          public.giveaway_ticket_from_bytes('\xffffffffffff'::bytea, 3);
--
-- 3. Immutability triggers exist:
--   SELECT tgname FROM pg_trigger WHERE tgrelid IN ('public.giveaway_draws'::regclass,
--          'public.giveaway_draw_entries'::regclass) AND NOT tgisinternal;
--
-- 4. Public API callable by anon, everything else not:
--   SELECT p.proname, has_function_privilege('anon', p.oid, 'EXECUTE') AS anon
--     FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
--      AND (p.proname LIKE '%giveaway%') ORDER BY 2 DESC, 1;
--
-- 5. What the public sees (no e-mails, no participants):
--   SET ROLE anon; SELECT public.get_public_giveaways(false); RESET ROLE;
