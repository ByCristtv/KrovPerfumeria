-- ============================================================================
-- 20261119000100_giveaway_winner_confirmation.sql
-- Sorteos, part 4: the draw picks a CANDIDATE; an admin confirms the winner.
--
-- WHY: before announcing anyone, the admin contacts the person drawn (e-mail,
-- DM, TikTok message). No answer -> that candidate is rejected (with a
-- reason) and the selector runs again. Only a candidate who answered is
-- confirmed, and only that finalizes the giveaway.
--
-- ATTEMPTS (giveaway_draws, one row per run of the selector):
--   outcome   pending   -> drawn, being contacted (at most ONE per giveaway)
--             rejected  -> did not answer / not valid; reason required. Final.
--             confirmed -> the winner (at most ONE per giveaway). Final.
--   draw_number 1, 2, 3 ... (attempt number).
--
-- FAIRNESS RULES (enforced here, not in the UI):
--   * Attempt 1 freezes the participant list exactly as before (latest
--     calculation, re-run of the engine, admin-confirmed totals).
--   * Every later attempt draws from THAT SAME frozen list minus every
--     rejected candidate (re-numbered ticket ranges, fresh CSPRNG sample).
--     Nobody can be added, re-weighted or re-calculated between attempts,
--     and a rejected identity can never come back (UNIQUE per giveaway).
--   * From the first attempt on, the list is frozen at the table level:
--     no recalculation, no exclusion changes, no change to dates, audience,
--     sources or purchase rules, no unpublishing. Cancelling is possible only
--     while no candidate is pending and no winner is confirmed.
--   * Each attempt keeps its own immutable snapshot, sample and hash. A
--     decision is taken once (pending -> rejected | confirmed) and is
--     audited with the admin and the reason / note.
--   * The giveaway becomes 'drawn' only on confirmation; until then the
--     public sees it as ended, with no name. Only a CONFIRMED and PUBLISHED
--     winner is ever public.
--
-- LEGACY: draws made under 20261118000300 were final winners; they become
-- attempt 1 'confirmed' (their giveaways are already 'drawn').
--
-- Depends on: 20261118000100 / 0200 / 0300. Idempotent. Error contract:
-- lib/giveaways/errors.ts.
-- ============================================================================

BEGIN;

DO $$
BEGIN
  IF to_regclass('public.giveaway_draws') IS NULL THEN
    RAISE EXCEPTION 'Apply 20261118000300_giveaway_draws.sql first.';
  END IF;
END $$;


-- ────────────────────────────────────────────────────────────────────────────
-- 1. Attempt outcome + decision columns
-- ────────────────────────────────────────────────────────────────────────────
-- 'confirmed' as the ADD default fills legacy rows (final winners) without an
-- UPDATE; new attempts then default to 'pending'.
ALTER TABLE public.giveaway_draws
  ADD COLUMN IF NOT EXISTS outcome       TEXT NOT NULL DEFAULT 'confirmed',
  ADD COLUMN IF NOT EXISTS decided_at    TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS decided_by    UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS decision_note TEXT;
ALTER TABLE public.giveaway_draws ALTER COLUMN outcome SET DEFAULT 'pending';

COMMENT ON COLUMN public.giveaway_draws.draw_number IS
  'Attempt number: 1 freezes the participant list; later attempts exclude rejected candidates.';
COMMENT ON COLUMN public.giveaway_draws.outcome IS
  'pending (being contacted) | rejected (reason in decision_note) | confirmed (the winner).';

-- Legacy winners: decided when drawn. The guard trigger forbids this UPDATE,
-- so it is disabled for this statement only (same transaction).
ALTER TABLE public.giveaway_draws DISABLE TRIGGER trg_giveaway_draws_guard;
UPDATE public.giveaway_draws
   SET decided_at = executed_at,
       decided_by = executed_by,
       decision_note = 'Ganador registrado antes de la confirmación manual (20261119000100).'
 WHERE outcome = 'confirmed' AND decided_at IS NULL;
ALTER TABLE public.giveaway_draws ENABLE TRIGGER trg_giveaway_draws_guard;


-- ────────────────────────────────────────────────────────────────────────────
-- 2. Constraints: several attempts, one pending, one winner, no repeats
-- ────────────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  c RECORD;
BEGIN
  -- 0300 allowed attempt 1 only.
  FOR c IN SELECT conname FROM pg_constraint
            WHERE conrelid = 'public.giveaway_draws'::regclass AND contype = 'c'
              AND pg_get_constraintdef(oid) ~ '\(draw_number = 1\)' LOOP
    EXECUTE format('ALTER TABLE public.giveaway_draws DROP CONSTRAINT %I', c.conname);
  END LOOP;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.giveaway_draws'::regclass
                  AND conname = 'giveaway_draws_attempt_positive') THEN
    ALTER TABLE public.giveaway_draws
      ADD CONSTRAINT giveaway_draws_attempt_positive CHECK (draw_number >= 1);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.giveaway_draws'::regclass
                  AND conname = 'giveaway_draws_outcome_valid') THEN
    ALTER TABLE public.giveaway_draws
      ADD CONSTRAINT giveaway_draws_outcome_valid CHECK (outcome IN ('pending', 'rejected', 'confirmed'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.giveaway_draws'::regclass
                  AND conname = 'giveaway_draws_decision_consistent') THEN
    ALTER TABLE public.giveaway_draws
      ADD CONSTRAINT giveaway_draws_decision_consistent CHECK ((outcome = 'pending') = (decided_at IS NULL));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.giveaway_draws'::regclass
                  AND conname = 'giveaway_draws_rejection_reason') THEN
    ALTER TABLE public.giveaway_draws
      ADD CONSTRAINT giveaway_draws_rejection_reason CHECK (
        outcome <> 'rejected' OR char_length(btrim(COALESCE(decision_note, ''))) BETWEEN 5 AND 500);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.giveaway_draws'::regclass
                  AND conname = 'giveaway_draws_note_length') THEN
    ALTER TABLE public.giveaway_draws
      ADD CONSTRAINT giveaway_draws_note_length CHECK (decision_note IS NULL OR char_length(decision_note) <= 500);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.giveaway_draws'::regclass
                  AND conname = 'giveaway_draws_publish_confirmed') THEN
    ALTER TABLE public.giveaway_draws
      ADD CONSTRAINT giveaway_draws_publish_confirmed CHECK (result_published_at IS NULL OR outcome = 'confirmed');
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS giveaway_draws_one_pending
  ON public.giveaway_draws (giveaway_id) WHERE outcome = 'pending';
CREATE UNIQUE INDEX IF NOT EXISTS giveaway_draws_one_confirmed
  ON public.giveaway_draws (giveaway_id) WHERE outcome = 'confirmed';
-- A rejected (or pending / confirmed) identity is never drawn again.
CREATE UNIQUE INDEX IF NOT EXISTS giveaway_draws_identity_once
  ON public.giveaway_draws (giveaway_id, winner_identity_key);


-- ────────────────────────────────────────────────────────────────────────────
-- 3. Guard: what defines an attempt never changes; a decision is taken once
-- ────────────────────────────────────────────────────────────────────────────
-- Replaces 0300's guard (same trigger). Allowed changes:
--   * pending -> rejected | confirmed (with decided_at / decided_by / note);
--   * publication flag (the CHECK above keeps it on confirmed attempts);
--   * actor ids set to NULL by ON DELETE SET NULL (account deleted).
CREATE OR REPLACE FUNCTION public.giveaway_draws_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'giveaway_draw_immutable';
  END IF;
  IF (to_jsonb(NEW) - ARRAY['outcome', 'decided_at', 'decided_by', 'decision_note',
                            'result_published_at', 'result_published_by', 'executed_by'])
     IS DISTINCT FROM
     (to_jsonb(OLD) - ARRAY['outcome', 'decided_at', 'decided_by', 'decision_note',
                            'result_published_at', 'result_published_by', 'executed_by']) THEN
    RAISE EXCEPTION 'giveaway_draw_immutable';
  END IF;
  IF NEW.executed_by IS DISTINCT FROM OLD.executed_by AND NEW.executed_by IS NOT NULL THEN
    RAISE EXCEPTION 'giveaway_draw_immutable';
  END IF;
  IF (NEW.outcome, NEW.decided_at, NEW.decision_note) IS DISTINCT FROM (OLD.outcome, OLD.decided_at, OLD.decision_note)
     AND (OLD.outcome <> 'pending' OR NEW.outcome = 'pending') THEN
    RAISE EXCEPTION 'giveaway_draw_immutable';
  END IF;
  IF NEW.decided_by IS DISTINCT FROM OLD.decided_by AND NEW.decided_by IS NOT NULL AND OLD.outcome <> 'pending' THEN
    RAISE EXCEPTION 'giveaway_draw_immutable';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.giveaway_draws_guard() FROM PUBLIC, anon, authenticated;


-- ────────────────────────────────────────────────────────────────────────────
-- 4. The participant list is frozen from the first attempt on (table level)
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.giveaway_has_draw(p_giveaway_id UUID)
RETURNS BOOLEAN
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (SELECT 1 FROM public.giveaway_draws d WHERE d.giveaway_id = p_giveaway_id);
$$;

-- Participants and calculations: no insert, no change. Columns an
-- ON DELETE SET NULL may clear (account / import deleted) stay writable, and
-- deletes are not blocked here (draws reference their rows with RESTRICT).
CREATE OR REPLACE FUNCTION public.giveaway_freeze_after_draw()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_free TEXT[];
  v_new  JSONB;
  v_old  JSONB;
  v_col  TEXT;
BEGIN
  IF NOT public.giveaway_has_draw(NEW.giveaway_id) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    RAISE EXCEPTION 'giveaway_participants_frozen';
  END IF;
  IF TG_TABLE_NAME = 'giveaway_participants' THEN
    v_free := ARRAY['user_id', 'source_record_id', 'last_calculation_id', 'excluded_by', 'updated_at'];
  ELSE
    v_free := ARRAY['instagram_batch_id', 'tiktok_batch_id', 'calculated_by'];
  END IF;
  v_new := to_jsonb(NEW);
  v_old := to_jsonb(OLD);
  IF (v_new - v_free) IS DISTINCT FROM (v_old - v_free) THEN
    RAISE EXCEPTION 'giveaway_participants_frozen';
  END IF;
  -- Those columns may only be CLEARED (ON DELETE SET NULL), never re-pointed.
  FOREACH v_col IN ARRAY v_free LOOP
    IF v_col <> 'updated_at' AND v_new -> v_col IS DISTINCT FROM v_old -> v_col
       AND jsonb_typeof(v_new -> v_col) <> 'null' THEN
      RAISE EXCEPTION 'giveaway_participants_frozen';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_giveaway_participants_frozen ON public.giveaway_participants;
CREATE TRIGGER trg_giveaway_participants_frozen
  BEFORE INSERT OR UPDATE ON public.giveaway_participants
  FOR EACH ROW EXECUTE FUNCTION public.giveaway_freeze_after_draw();
DROP TRIGGER IF EXISTS trg_giveaway_calculations_frozen ON public.giveaway_calculations;
CREATE TRIGGER trg_giveaway_calculations_frozen
  BEFORE INSERT OR UPDATE ON public.giveaway_calculations
  FOR EACH ROW EXECUTE FUNCTION public.giveaway_freeze_after_draw();

-- The giveaway row: nothing the entries depend on, no unpublishing, and
-- 'drawn' only with a confirmed winner.
CREATE OR REPLACE FUNCTION public.giveaway_draw_lifecycle_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.status = 'drawn' AND OLD.status IS DISTINCT FROM 'drawn'
     AND NOT EXISTS (SELECT 1 FROM public.giveaway_draws d
                      WHERE d.giveaway_id = NEW.id AND d.outcome = 'confirmed') THEN
    RAISE EXCEPTION 'giveaway_winner_not_confirmed';
  END IF;
  IF NOT public.giveaway_has_draw(NEW.id) THEN
    RETURN NEW;
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NEW.status <> 'drawn' THEN
    IF NEW.status <> 'cancelled' THEN
      RAISE EXCEPTION 'giveaway_draw_started';
    END IF;
    IF EXISTS (SELECT 1 FROM public.giveaway_draws d
                WHERE d.giveaway_id = NEW.id AND d.outcome IN ('pending', 'confirmed')) THEN
      RAISE EXCEPTION 'giveaway_candidate_pending';
    END IF;
  END IF;
  IF NEW.config_version IS DISTINCT FROM OLD.config_version
     OR NEW.starts_at IS DISTINCT FROM OLD.starts_at
     OR NEW.ends_at IS DISTINCT FROM OLD.ends_at
     OR NEW.audience IS DISTINCT FROM OLD.audience
     OR NEW.require_verified_email IS DISTINCT FROM OLD.require_verified_email
     OR NEW.published_at IS DISTINCT FROM OLD.published_at THEN
    RAISE EXCEPTION 'giveaway_participants_frozen';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_giveaway_draw_lifecycle ON public.giveaways;
CREATE TRIGGER trg_giveaway_draw_lifecycle
  BEFORE UPDATE ON public.giveaways
  FOR EACH ROW EXECUTE FUNCTION public.giveaway_draw_lifecycle_guard();

REVOKE ALL ON FUNCTION public.giveaway_has_draw(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.giveaway_freeze_after_draw() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.giveaway_draw_lifecycle_guard() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.giveaway_has_draw(UUID) TO service_role;


-- ────────────────────────────────────────────────────────────────────────────
-- 5. The redraw pool: attempt 1's frozen list minus rejected candidates
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.giveaway_redraw_pool(p_giveaway_id UUID)
RETURNS TABLE (participant_id UUID, identity_key TEXT, source TEXT, public_label TEXT, entries INTEGER)
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT e.participant_id, e.identity_key, e.source, e.public_label, e.entries
    FROM public.giveaway_draws f
    JOIN public.giveaway_draw_entries e ON e.draw_id = f.id
   WHERE f.giveaway_id = p_giveaway_id
     AND f.draw_number = 1
     AND NOT EXISTS (SELECT 1 FROM public.giveaway_draws r
                      WHERE r.giveaway_id = p_giveaway_id
                        AND r.outcome = 'rejected'
                        AND r.winner_identity_key = e.identity_key);
$$;

REVOKE ALL ON FUNCTION public.giveaway_redraw_pool(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.giveaway_redraw_pool(UUID) TO service_role;


-- ────────────────────────────────────────────────────────────────────────────
-- 6. Draw summary (what the admin confirms) — now attempt-aware
-- ────────────────────────────────────────────────────────────────────────────
--   mode first     no attempt yet: totals of the latest calculation (as before)
--        pending   a candidate is being contacted: confirm or reject first
--        redraw    every candidate so far was rejected: totals of the pool
--        confirmed the winner is confirmed
CREATE OR REPLACE FUNCTION public.admin_get_giveaway_draw_summary(p_giveaway_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_g         public.giveaways%ROWTYPE;
  v_calc      public.giveaway_calculations%ROWTYPE;
  v_first     public.giveaway_draws%ROWTYPE;
  v_current   public.giveaway_draws%ROWTYPE;
  v_mode      TEXT;
  v_ig        UUID;
  v_tt        UUID;
  v_pending   INTEGER;
  v_entries   BIGINT;
  v_count     INTEGER;
  v_top       JSONB;
  v_attempts  JSONB;
  v_rejected  INTEGER;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'giveaway_forbidden';
  END IF;
  SELECT * INTO v_g FROM public.giveaways WHERE id = p_giveaway_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'giveaway_not_found';
  END IF;

  SELECT * INTO v_first FROM public.giveaway_draws WHERE giveaway_id = v_g.id AND draw_number = 1;
  SELECT * INTO v_current FROM public.giveaway_draws
   WHERE giveaway_id = v_g.id AND outcome IN ('pending', 'confirmed')
   ORDER BY (outcome = 'confirmed') DESC LIMIT 1;
  SELECT count(*) INTO v_rejected FROM public.giveaway_draws WHERE giveaway_id = v_g.id AND outcome = 'rejected';
  v_mode := CASE
    WHEN v_current.outcome = 'confirmed' THEN 'confirmed'
    WHEN v_current.outcome = 'pending' THEN 'pending'
    WHEN v_first.id IS NOT NULL THEN 'redraw'
    ELSE 'first' END;

  SELECT count(*) INTO v_pending FROM public.giveaway_import_batches
   WHERE giveaway_id = v_g.id AND status IN ('staging', 'previewed');
  v_ig := public.giveaway_active_batch(v_g.id, 'instagram');
  v_tt := public.giveaway_active_batch(v_g.id, 'tiktok');

  IF v_first.id IS NULL THEN
    SELECT * INTO v_calc FROM public.giveaway_calculations WHERE giveaway_id = v_g.id ORDER BY seq DESC LIMIT 1;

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
  ELSE
    -- Frozen by attempt 1: its calculation, minus rejected candidates.
    SELECT * INTO v_calc FROM public.giveaway_calculations WHERE id = v_first.calculation_id;

    SELECT COALESCE(sum(pool.entries), 0), count(*)
      INTO v_entries, v_count
      FROM public.giveaway_redraw_pool(v_g.id) pool;

    SELECT COALESCE(jsonb_agg(t), '[]'::jsonb) INTO v_top FROM (
      SELECT pool.source, pool.public_label AS label, pool.entries,
             round(100.0 * pool.entries / NULLIF(v_entries, 0), 2) AS probability_pct
        FROM public.giveaway_redraw_pool(v_g.id) pool
       ORDER BY pool.entries DESC, pool.identity_key
       LIMIT 10) t;
  END IF;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'id', d.id, 'draw_number', d.draw_number, 'outcome', d.outcome,
           'executed_at', d.executed_at,
           'executed_by_name', (SELECT pr.full_name FROM public.profiles pr WHERE pr.id = d.executed_by),
           'winner_public_label', d.winner_public_label, 'winner_source', d.winner_source,
           'winner_identity_key', d.winner_identity_key,
           'winner_entries', (SELECT e.entries FROM public.giveaway_draw_entries e
                               WHERE e.draw_id = d.id AND e.ordinal = d.winner_ordinal),
           'total_entries', d.total_entries, 'participant_count', d.participant_count,
           'decided_at', d.decided_at,
           'decided_by_name', (SELECT pr.full_name FROM public.profiles pr WHERE pr.id = d.decided_by),
           'decision_note', d.decision_note)
         ORDER BY d.draw_number), '[]'::jsonb)
    INTO v_attempts
    FROM public.giveaway_draws d WHERE d.giveaway_id = v_g.id;

  RETURN jsonb_build_object(
    'giveaway', jsonb_build_object(
      'id', v_g.id, 'title', v_g.title, 'status', v_g.status, 'ends_at', v_g.ends_at,
      'config_version', v_g.config_version,
      'effective_status', public.giveaway_effective_status(v_g.status, v_g.starts_at, v_g.ends_at, now())),
    'mode', v_mode,
    'checks', jsonb_build_object(
      'published', v_g.status = 'published',
      'ended', now() >= v_g.ends_at,
      'has_calculation', v_calc.id IS NOT NULL,
      -- After attempt 1 the list is frozen: configuration and imports can
      -- no longer drift, so these hold by construction.
      'config_current', v_first.id IS NOT NULL
                        OR (v_calc.id IS NOT NULL AND v_calc.config_version = v_g.config_version),
      'imports_current', v_first.id IS NOT NULL
                         OR (v_calc.id IS NOT NULL AND v_calc.instagram_batch_id IS NOT DISTINCT FROM v_ig
                             AND v_calc.tiktok_batch_id IS NOT DISTINCT FROM v_tt),
      'no_pending_imports', v_pending = 0,
      'has_participants', v_count > 0,
      'no_pending_candidate', v_mode IN ('first', 'redraw')),
    'calculation', CASE WHEN v_calc.id IS NULL THEN NULL ELSE jsonb_build_object(
      'id', v_calc.id, 'calculated_at', v_calc.calculated_at, 'last_confirmed_at', v_calc.last_confirmed_at) END,
    'eligible_participants', v_count,
    'eligible_entries', v_entries,
    'rejected_count', v_rejected,
    'top', v_top,
    'attempts', v_attempts,
    'draw', CASE WHEN v_current.id IS NULL THEN NULL ELSE jsonb_build_object(
      'id', v_current.id, 'draw_number', v_current.draw_number, 'outcome', v_current.outcome,
      'executed_at', v_current.executed_at, 'winner_public_label', v_current.winner_public_label,
      'winner_source', v_current.winner_source, 'result_published_at', v_current.result_published_at) END
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_get_giveaway_draw_summary(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_get_giveaway_draw_summary(UUID) TO authenticated, service_role;


-- ────────────────────────────────────────────────────────────────────────────
-- 7. admin_execute_giveaway_draw — draws the next CANDIDATE
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.giveaway_draw_result(p_draw public.giveaway_draws, p_replayed BOOLEAN)
RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT jsonb_build_object(
    'draw_id', p_draw.id, 'giveaway_id', p_draw.giveaway_id, 'replayed', p_replayed,
    'draw_number', p_draw.draw_number, 'outcome', p_draw.outcome,
    'executed_at', p_draw.executed_at, 'total_entries', p_draw.total_entries,
    'participant_count', p_draw.participant_count, 'winning_ticket', p_draw.winning_ticket,
    'winner_ordinal', p_draw.winner_ordinal, 'winner_source', p_draw.winner_source,
    'winner_public_label', p_draw.winner_public_label, 'snapshot_hash', p_draw.snapshot_hash);
$$;

REVOKE ALL ON FUNCTION public.giveaway_draw_result(public.giveaway_draws, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.giveaway_draw_result(public.giveaway_draws, BOOLEAN) TO service_role;

-- Same signature as 0300. One transaction, serialized by the giveaway lock:
--   replay (same request id -> same attempt) -> refuse while a candidate is
--   pending or a winner is confirmed -> prerequisites -> snapshot (attempt 1:
--   the confirmed calculation, as before; later: the frozen pool) -> totals
--   must equal what the admin confirmed -> CSPRNG + rejection sampling ->
--   attempt row 'pending' + its immutable snapshot. The giveaway stays
--   'published' (publicly: ended) until a candidate is confirmed.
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
  v_first    public.giveaway_draws%ROWTYPE;
  v_calc     public.giveaway_calculations%ROWTYPE;
  v_hash     TEXT;
  v_total    BIGINT;
  v_count    INTEGER;
  v_bytes    BYTEA;
  v_ticket   BIGINT;
  v_rejected INTEGER := 0;
  v_winner   RECORD;
  v_snapshot TEXT;
  v_number   INTEGER;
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

  -- Double click / retry: the SAME attempt.
  SELECT * INTO v_existing FROM public.giveaway_draws WHERE request_id = p_request_id;
  IF FOUND THEN
    IF v_existing.giveaway_id <> v_g.id THEN
      RAISE EXCEPTION 'giveaway_invalid_payload';
    END IF;
    RETURN public.giveaway_draw_result(v_existing, true);
  END IF;

  IF EXISTS (SELECT 1 FROM public.giveaway_draws WHERE giveaway_id = v_g.id AND outcome = 'confirmed') THEN
    RAISE EXCEPTION 'giveaway_already_drawn';
  END IF;
  IF EXISTS (SELECT 1 FROM public.giveaway_draws WHERE giveaway_id = v_g.id AND outcome = 'pending') THEN
    RAISE EXCEPTION 'giveaway_candidate_pending';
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

  CREATE TEMP TABLE IF NOT EXISTS giveaway_draw_snapshot (
    ordinal INTEGER PRIMARY KEY, participant_id UUID, identity_key TEXT, source TEXT,
    public_label TEXT, entries INTEGER, ticket_from BIGINT, ticket_to BIGINT
  ) ON COMMIT DROP;
  TRUNCATE pg_temp.giveaway_draw_snapshot;

  SELECT * INTO v_first FROM public.giveaway_draws WHERE giveaway_id = v_g.id AND draw_number = 1;

  IF v_first.id IS NULL THEN
    -- ── Attempt 1: freeze the confirmed calculation (unchanged from 0300) ──
    SELECT * INTO v_calc FROM public.giveaway_calculations WHERE giveaway_id = v_g.id ORDER BY seq DESC LIMIT 1;
    IF v_calc.id IS NULL OR v_calc.id <> p_calculation_id THEN
      RAISE EXCEPTION 'giveaway_calculation_changed';
    END IF;
    IF v_calc.config_version <> v_g.config_version
       OR v_calc.instagram_batch_id IS DISTINCT FROM public.giveaway_active_batch(v_g.id, 'instagram')
       OR v_calc.tiktok_batch_id IS DISTINCT FROM public.giveaway_active_batch(v_g.id, 'tiktok') THEN
      RAISE EXCEPTION 'giveaway_calculation_stale';
    END IF;
    v_hash := public.giveaway_compute_result(v_g.id);
    IF v_hash <> v_calc.result_hash THEN
      RAISE EXCEPTION 'giveaway_calculation_stale';
    END IF;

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
  ELSE
    -- ── Later attempt: the frozen list minus every rejected candidate ──────
    IF p_calculation_id <> v_first.calculation_id THEN
      RAISE EXCEPTION 'giveaway_calculation_changed';
    END IF;
    SELECT * INTO v_calc FROM public.giveaway_calculations WHERE id = v_first.calculation_id;

    INSERT INTO pg_temp.giveaway_draw_snapshot
    SELECT row_number() OVER w,
           pool.participant_id, pool.identity_key, pool.source, pool.public_label, pool.entries,
           COALESCE(sum(pool.entries) OVER (w ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0),
           sum(pool.entries) OVER (w ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)
      FROM public.giveaway_redraw_pool(v_g.id) pool
    WINDOW w AS (ORDER BY pool.identity_key);
  END IF;

  SELECT COALESCE(max(ticket_to), 0), count(*) INTO v_total, v_count FROM pg_temp.giveaway_draw_snapshot;
  IF v_count = 0 OR v_total = 0 THEN
    RAISE EXCEPTION '%', CASE WHEN v_first.id IS NULL THEN 'giveaway_no_participants'
                              ELSE 'giveaway_no_candidates_left' END;
  END IF;
  IF v_total IS DISTINCT FROM p_expected_entries OR v_count IS DISTINCT FROM p_expected_participants THEN
    RAISE EXCEPTION 'giveaway_summary_changed';
  END IF;

  -- ── Ticket: CSPRNG + rejection sampling (unchanged) ──────────────────────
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

  -- Contact details as they are NOW (admin-only), to reach the candidate.
  SELECT CASE WHEN p.source = 'krov' THEN jsonb_strip_nulls(jsonb_build_object(
                'email', (SELECT u.email FROM auth.users u WHERE u.id = p.user_id),
                'full_name', (SELECT pr.full_name FROM public.profiles pr WHERE pr.id = p.user_id),
                'phone', (SELECT pr.phone FROM public.profiles pr WHERE pr.id = p.user_id),
                'user_id', p.user_id))
              ELSE jsonb_strip_nulls(jsonb_build_object('username', p.username, 'profile_url', p.profile_url))
         END
    INTO v_contact
    FROM public.giveaway_participants p WHERE p.id = v_winner.participant_id;

  SELECT COALESCE(max(draw_number), 0) + 1 INTO v_number FROM public.giveaway_draws WHERE giveaway_id = v_g.id;

  INSERT INTO public.giveaway_draws (
    id, giveaway_id, draw_number, outcome, calculation_id, calculation_hash, config_version, request_id,
    total_entries, participant_count, snapshot_hash, random_source, random_sample_hex, rejected_samples,
    winning_ticket, winner_ordinal, winner_participant_id, winner_identity_key, winner_source,
    winner_public_label, winner_contact, executed_by
  ) VALUES (
    v_draw_id, v_g.id, v_number, 'pending', v_calc.id, v_calc.result_hash, v_g.config_version, p_request_id,
    v_total, v_count, v_snapshot, 'pgcrypto.gen_random_bytes(6) + rejection sampling',
    encode(v_bytes, 'hex'), v_rejected,
    v_ticket, v_winner.ordinal, v_winner.participant_id, v_winner.identity_key, v_winner.source,
    v_winner.public_label, COALESCE(v_contact, '{}'::jsonb), v_actor
  );

  INSERT INTO public.giveaway_draw_entries (
    draw_id, ordinal, participant_id, identity_key, source, public_label, entries, ticket_from, ticket_to)
  SELECT v_draw_id, ordinal, participant_id, identity_key, source, public_label, entries, ticket_from, ticket_to
    FROM pg_temp.giveaway_draw_snapshot;

  INSERT INTO public.giveaway_audit_log (giveaway_id, actor_id, action, details)
  VALUES (v_g.id, v_actor, 'draw.execute',
          jsonb_build_object('draw_id', v_draw_id, 'draw_number', v_number, 'calculation_id', v_calc.id,
                             'total_entries', v_total, 'participants', v_count,
                             'winning_ticket', v_ticket, 'candidate_identity_key', v_winner.identity_key,
                             'snapshot_hash', v_snapshot));

  SELECT * INTO v_draw FROM public.giveaway_draws WHERE id = v_draw_id;
  RETURN public.giveaway_draw_result(v_draw, false);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_execute_giveaway_draw(UUID, UUID, BIGINT, INTEGER, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_execute_giveaway_draw(UUID, UUID, BIGINT, INTEGER, UUID) TO authenticated, service_role;


-- ────────────────────────────────────────────────────────────────────────────
-- 8. Decisions: reject the candidate / confirm the winner
-- ────────────────────────────────────────────────────────────────────────────
-- Both lock the giveaway first (same order as the draw), then the attempt.
-- Repeating the same decision is a no-op that reports replayed = true.
CREATE OR REPLACE FUNCTION public.admin_reject_giveaway_candidate(
  p_draw_id UUID,
  p_reason  TEXT
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor   UUID := auth.uid();
  v_reason  TEXT := NULLIF(btrim(COALESCE(p_reason, '')), '');
  v_gid     UUID;
  v_g       public.giveaways%ROWTYPE;
  v_draw    public.giveaway_draws%ROWTYPE;
  v_left    INTEGER;
  v_entries BIGINT;
  v_replay  BOOLEAN := false;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'giveaway_forbidden';
  END IF;
  IF p_draw_id IS NULL THEN
    RAISE EXCEPTION 'giveaway_invalid_payload';
  END IF;
  SELECT giveaway_id INTO v_gid FROM public.giveaway_draws WHERE id = p_draw_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'giveaway_not_drawn';
  END IF;
  SELECT * INTO v_g FROM public.giveaways WHERE id = v_gid FOR UPDATE;
  SELECT * INTO v_draw FROM public.giveaway_draws WHERE id = p_draw_id FOR UPDATE;

  IF v_draw.outcome = 'rejected' THEN
    v_replay := true;
  ELSIF v_draw.outcome <> 'pending' THEN
    RAISE EXCEPTION 'giveaway_candidate_not_pending';
  ELSE
    IF v_g.status <> 'published' THEN
      RAISE EXCEPTION 'giveaway_locked';
    END IF;
    IF v_reason IS NULL OR char_length(v_reason) NOT BETWEEN 5 AND 500 THEN
      RAISE EXCEPTION 'giveaway_reason_required';
    END IF;
    UPDATE public.giveaway_draws
       SET outcome = 'rejected', decided_at = clock_timestamp(), decided_by = v_actor, decision_note = v_reason
     WHERE id = v_draw.id;
    INSERT INTO public.giveaway_audit_log (giveaway_id, actor_id, action, details)
    VALUES (v_g.id, v_actor, 'draw.reject',
            jsonb_build_object('draw_id', v_draw.id, 'draw_number', v_draw.draw_number,
                               'candidate_identity_key', v_draw.winner_identity_key, 'reason', v_reason));
  END IF;

  SELECT count(*), COALESCE(sum(pool.entries), 0) INTO v_left, v_entries
    FROM public.giveaway_redraw_pool(v_g.id) pool;
  RETURN jsonb_build_object('draw_id', v_draw.id, 'outcome', 'rejected', 'replayed', v_replay,
                            'remaining_participants', v_left, 'remaining_entries', v_entries);
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_confirm_giveaway_winner(
  p_draw_id UUID,
  p_note    TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor  UUID := auth.uid();
  v_note   TEXT := NULLIF(btrim(COALESCE(p_note, '')), '');
  v_gid    UUID;
  v_g      public.giveaways%ROWTYPE;
  v_draw   public.giveaway_draws%ROWTYPE;
  v_replay BOOLEAN := false;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'giveaway_forbidden';
  END IF;
  IF p_draw_id IS NULL THEN
    RAISE EXCEPTION 'giveaway_invalid_payload';
  END IF;
  IF v_note IS NOT NULL AND char_length(v_note) > 500 THEN
    RAISE EXCEPTION 'giveaway_note_too_long';
  END IF;
  SELECT giveaway_id INTO v_gid FROM public.giveaway_draws WHERE id = p_draw_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'giveaway_not_drawn';
  END IF;
  SELECT * INTO v_g FROM public.giveaways WHERE id = v_gid FOR UPDATE;
  SELECT * INTO v_draw FROM public.giveaway_draws WHERE id = p_draw_id FOR UPDATE;

  IF v_draw.outcome = 'confirmed' THEN
    v_replay := true;
  ELSIF v_draw.outcome <> 'pending' THEN
    RAISE EXCEPTION 'giveaway_candidate_not_pending';
  ELSE
    IF v_g.status <> 'published' THEN
      RAISE EXCEPTION 'giveaway_locked';
    END IF;
    UPDATE public.giveaway_draws
       SET outcome = 'confirmed', decided_at = clock_timestamp(), decided_by = v_actor, decision_note = v_note
     WHERE id = v_draw.id;
    UPDATE public.giveaways SET status = 'drawn', updated_by = v_actor, updated_at = clock_timestamp()
     WHERE id = v_g.id;
    INSERT INTO public.giveaway_audit_log (giveaway_id, actor_id, action, details)
    VALUES (v_g.id, v_actor, 'draw.confirm',
            jsonb_build_object('draw_id', v_draw.id, 'draw_number', v_draw.draw_number,
                               'winner_identity_key', v_draw.winner_identity_key, 'note', v_note));
  END IF;

  RETURN jsonb_build_object('draw_id', v_draw.id, 'outcome', 'confirmed', 'replayed', v_replay,
                            'draw_number', v_draw.draw_number);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_reject_giveaway_candidate(UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_confirm_giveaway_winner(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_reject_giveaway_candidate(UUID, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_confirm_giveaway_winner(UUID, TEXT) TO authenticated, service_role;


-- ────────────────────────────────────────────────────────────────────────────
-- 9. Admin detail of the CURRENT attempt + result publication
-- ────────────────────────────────────────────────────────────────────────────
-- Current = the pending candidate, else the confirmed winner, else the latest
-- (rejected) attempt. Every attempt is listed by the summary.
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
  SELECT * INTO v_draw FROM public.giveaway_draws
   WHERE giveaway_id = p_giveaway_id
   ORDER BY (outcome = 'pending') DESC, (outcome = 'confirmed') DESC, draw_number DESC
   LIMIT 1;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  RETURN to_jsonb(v_draw) || jsonb_build_object(
    'executed_by_name', (SELECT pr.full_name FROM public.profiles pr WHERE pr.id = v_draw.executed_by),
    'decided_by_name', (SELECT pr.full_name FROM public.profiles pr WHERE pr.id = v_draw.decided_by),
    'winner_entries', (SELECT e.entries FROM public.giveaway_draw_entries e
                        WHERE e.draw_id = v_draw.id AND e.ordinal = v_draw.winner_ordinal),
    'winner_ticket_from', (SELECT e.ticket_from FROM public.giveaway_draw_entries e
                            WHERE e.draw_id = v_draw.id AND e.ordinal = v_draw.winner_ordinal),
    'winner_ticket_to', (SELECT e.ticket_to FROM public.giveaway_draw_entries e
                          WHERE e.draw_id = v_draw.id AND e.ordinal = v_draw.winner_ordinal),
    'snapshot_hash_check', (SELECT encode(sha256(convert_to(
                               string_agg(e.ordinal || '|' || e.identity_key || '|' || e.entries || '|'
                                          || e.ticket_from || '|' || e.ticket_to, E'\n' ORDER BY e.ordinal), 'UTF8')), 'hex')
                              FROM public.giveaway_draw_entries e WHERE e.draw_id = v_draw.id)
  );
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
   WHERE giveaway_id = p_giveaway_id AND outcome = 'confirmed' FOR UPDATE;
  IF NOT FOUND THEN
    IF public.giveaway_has_draw(p_giveaway_id) THEN
      RAISE EXCEPTION 'giveaway_winner_not_confirmed';
    END IF;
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
REVOKE ALL ON FUNCTION public.admin_set_giveaway_result_published(UUID, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_get_giveaway_draw(UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_set_giveaway_result_published(UUID, BOOLEAN) TO authenticated, service_role;


-- ────────────────────────────────────────────────────────────────────────────
-- 10. Public card: only a CONFIRMED and PUBLISHED winner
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
       WHERE d.giveaway_id = p_g.id AND d.outcome = 'confirmed' AND d.result_published_at IS NOT NULL)
  );
$$;

REVOKE ALL ON FUNCTION public.giveaway_public_card(public.giveaways, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.giveaway_public_card(public.giveaways, TIMESTAMPTZ) TO service_role;

COMMIT;


-- ============================================================================
-- VERIFICATION (read-only)
-- ============================================================================
-- 1. New columns + constraints (expect 4 columns, 6 constraints, 3 indexes):
--   SELECT column_name FROM information_schema.columns
--    WHERE table_schema = 'public' AND table_name = 'giveaway_draws'
--      AND column_name IN ('outcome', 'decided_at', 'decided_by', 'decision_note');
--   SELECT conname FROM pg_constraint WHERE conrelid = 'public.giveaway_draws'::regclass
--      AND conname LIKE 'giveaway_draws_%' AND contype = 'c' ORDER BY 1;
--   SELECT indexname FROM pg_indexes WHERE tablename = 'giveaway_draws'
--      AND indexname IN ('giveaway_draws_one_pending', 'giveaway_draws_one_confirmed', 'giveaway_draws_identity_once');
--
-- 2. Legacy draws became confirmed winners (expect 0 rows):
--   SELECT d.id FROM public.giveaway_draws d JOIN public.giveaways g ON g.id = d.giveaway_id
--    WHERE g.status = 'drawn' AND d.outcome <> 'confirmed'
--      AND NOT EXISTS (SELECT 1 FROM public.giveaway_draws c WHERE c.giveaway_id = d.giveaway_id AND c.outcome = 'confirmed');
--
-- 3. Freeze triggers exist:
--   SELECT tgrelid::regclass, tgname FROM pg_trigger
--    WHERE tgname IN ('trg_giveaway_participants_frozen', 'trg_giveaway_calculations_frozen',
--                     'trg_giveaway_draw_lifecycle', 'trg_giveaway_draws_guard');
--
-- 4. Grants (the two new RPCs: authenticated yes, anon no):
--   SELECT p.proname, has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
--          has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth
--     FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
--      AND p.proname IN ('admin_reject_giveaway_candidate', 'admin_confirm_giveaway_winner',
--                        'giveaway_redraw_pool', 'giveaway_has_draw');
