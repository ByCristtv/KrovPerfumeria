-- ============================================================================
-- 20261118000200_giveaway_participants.sql
-- Sorteos (giveaways), part 2 of 3: follower imports, the participation
-- engine, participants, the entry ledger and exclusions.
--
-- NOBODY ENROLLS. Participants are GENERATED from the sources an admin enabled:
--   krov       registered KROV accounts (profiles + auth.users), filtered by
--              the giveaway's audience/rank and the account's own state
--   instagram  the ACTIVE imported Instagram follower snapshot of the giveaway
--   tiktok     the ACTIVE imported TikTok follower snapshot of the giveaway
--
-- IDENTITY POLICY: SEPARATE. One identity per source account, keyed
--   krov:<auth user id> | instagram:<normalized username> | tiktok:<normalized username>
-- Identities are NEVER merged across sources (same handle on Instagram and
-- TikTok = two identities). Within a source the key is unique per giveaway.
-- Purchase history / XP / rank belong to KROV identities only.
--
-- IMPORTS (per giveaway, per platform)
--   staging -> previewed -> active        (confirmed by an admin)
--                        -> cancelled     (or superseded by a newer preview)
--   staging -> failed                    (incomplete upload / bad file)
--   active  -> superseded                (a newer import was confirmed)
-- Exactly one ACTIVE batch per (giveaway, platform) — a partial unique index.
-- The active batch IS the platform's snapshot; a failed or cancelled import can
-- never replace it, and no batch or record is ever deleted (audit).
-- Imports are refused from ends_at on, and after a draw.
--
-- RECALCULATION (admin_recalculate_giveaway)
--   computes the full result into a temp table, hashes it, and:
--     same hash as the latest calculation -> nothing is written (idempotent),
--                                            last_confirmed_at is bumped
--     different                           -> a NEW calculation row, an upsert
--                                            of every participant, ledger rows
--                                            for that calculation only
--   Participants are never deleted: identities no longer produced become
--   is_active = false (reason source_disabled / not_in_current_sources).
--   A participant's total = SUM(ledger rows of its latest calculation).
--
-- KROV ELIGIBILITY (first failing rule is the recorded reason)
--   account_deleted · account_suspended (banned_until > now) · anonymous_account
--   · staff_account (role admin) · email_unverified (if the giveaway requires
--   it) · registered_after_end · rank_not_eligible (audience = 'ranks';
--   rank = highest public.levels row with required_xp <= experience_points,
--   evaluated at calculation time)
--
-- PURCHASE BONUS (KROV identities only, one tier per identity, never summed
--   across tiers): eligible orders = user's orders with order_status in the
--   rule's statuses (received / shipped), payment_status not failed/refunded,
--   wholesale optional, created in the rule's period and always before
--   ends_at. Metric = count | SUM(subtotal - discount) | SUM(xp_earned).
--   Tier = highest min_value <= metric; capped by max_entries.
--
-- Depends on: 20261118000100_giveaways_core.sql, auth.users, public.orders,
--             public.profile_experience_events.
-- Error contract: lib/giveaways/errors.ts. Idempotent; one transaction.
-- ============================================================================

BEGIN;

DO $$
BEGIN
  IF to_regclass('public.giveaways') IS NULL THEN
    RAISE EXCEPTION 'Apply 20261118000100_giveaways_core.sql first.';
  END IF;
END $$;


-- ────────────────────────────────────────────────────────────────────────────
-- 1. Import batches and their normalized records
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.giveaway_import_batches (
  id                UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  giveaway_id       UUID        NOT NULL REFERENCES public.giveaways(id) ON DELETE CASCADE,
  platform          TEXT        NOT NULL CHECK (platform IN ('instagram', 'tiktok')),
  status            TEXT        NOT NULL DEFAULT 'staging'
                    CHECK (status IN ('staging', 'previewed', 'active', 'superseded', 'cancelled', 'failed')),
  -- Client-generated per import attempt: a retried upload returns the same batch.
  request_id        UUID        NOT NULL,
  -- The platform's active batch when this preview was computed (optimistic lock).
  base_batch_id     UUID        REFERENCES public.giveaway_import_batches(id) ON DELETE SET NULL,
  -- Safe metadata only: [{ name, size, records, valid, invalid, duplicates, error }]
  file_reports      JSONB       NOT NULL DEFAULT '[]'::jsonb,
  -- A bounded sample of rejected records: [{ file, index, reason }]
  issues            JSONB       NOT NULL DEFAULT '[]'::jsonb,
  failure_reason    TEXT,
  total_records     INTEGER     NOT NULL DEFAULT 0 CHECK (total_records >= 0),
  valid_records     INTEGER     NOT NULL DEFAULT 0 CHECK (valid_records >= 0),
  invalid_records   INTEGER     NOT NULL DEFAULT 0 CHECK (invalid_records >= 0),
  duplicate_records INTEGER     NOT NULL DEFAULT 0 CHECK (duplicate_records >= 0),
  expected_records  INTEGER     NOT NULL DEFAULT 0 CHECK (expected_records BETWEEN 0 AND 200000),
  unique_records    INTEGER     NOT NULL DEFAULT 0 CHECK (unique_records >= 0),
  content_hash      TEXT,
  diff_unchanged    INTEGER,
  diff_added        INTEGER,
  diff_updated      INTEGER,
  diff_deactivated  INTEGER,
  created_by        UUID        REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  previewed_at      TIMESTAMPTZ,
  applied_by        UUID        REFERENCES public.profiles(id) ON DELETE SET NULL,
  applied_at        TIMESTAMPTZ,
  closed_by         UUID        REFERENCES public.profiles(id) ON DELETE SET NULL,
  closed_at         TIMESTAMPTZ,
  UNIQUE (giveaway_id, request_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS giveaway_import_batches_one_active
  ON public.giveaway_import_batches (giveaway_id, platform) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS giveaway_import_batches_giveaway_idx
  ON public.giveaway_import_batches (giveaway_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.giveaway_import_records (
  id                  BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  batch_id            UUID        NOT NULL REFERENCES public.giveaway_import_batches(id) ON DELETE CASCADE,
  normalized_username TEXT        NOT NULL CHECK (normalized_username ~ '^[a-z0-9._]{1,30}$'),
  -- As exported (case preserved) — for display and profile links only.
  username            TEXT        NOT NULL CHECK (char_length(username) BETWEEN 1 AND 30
                                                  AND lower(username) = normalized_username),
  profile_url         TEXT        CHECK (profile_url IS NULL OR (char_length(profile_url) <= 300
                                                                 AND profile_url ~ '^https://')),
  source_timestamp    TIMESTAMPTZ,
  UNIQUE (batch_id, normalized_username)
);


-- ────────────────────────────────────────────────────────────────────────────
-- 2. Calculations, participants, ledger
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.giveaway_calculations (
  id                 UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  seq                BIGINT      GENERATED ALWAYS AS IDENTITY,
  giveaway_id        UUID        NOT NULL REFERENCES public.giveaways(id) ON DELETE CASCADE,
  config_version     INTEGER     NOT NULL,
  config_snapshot    JSONB       NOT NULL,
  instagram_batch_id UUID        REFERENCES public.giveaway_import_batches(id) ON DELETE SET NULL,
  tiktok_batch_id    UUID        REFERENCES public.giveaway_import_batches(id) ON DELETE SET NULL,
  result_hash        TEXT        NOT NULL,
  participant_count  INTEGER     NOT NULL,
  eligible_count     INTEGER     NOT NULL,
  ineligible_count   INTEGER     NOT NULL,
  total_entries      BIGINT      NOT NULL,
  krov_count         INTEGER     NOT NULL,
  instagram_count    INTEGER     NOT NULL,
  tiktok_count       INTEGER     NOT NULL,
  calculated_by      UUID        REFERENCES public.profiles(id) ON DELETE SET NULL,
  calculated_at      TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  -- Bumped when a later recalculation produced exactly this result.
  last_confirmed_at  TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE UNIQUE INDEX IF NOT EXISTS giveaway_calculations_seq_key ON public.giveaway_calculations (seq);
CREATE INDEX IF NOT EXISTS giveaway_calculations_latest_idx
  ON public.giveaway_calculations (giveaway_id, seq DESC);

CREATE TABLE IF NOT EXISTS public.giveaway_participants (
  id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  giveaway_id         UUID        NOT NULL REFERENCES public.giveaways(id) ON DELETE CASCADE,
  source              TEXT        NOT NULL CHECK (source IN ('krov', 'instagram', 'tiktok')),
  identity_key        TEXT        NOT NULL CHECK (identity_key LIKE source || ':%'),
  -- KROV identities only. SET NULL keeps the participant (and its history) if
  -- the account is later deleted.
  user_id             UUID        REFERENCES public.profiles(id) ON DELETE SET NULL,
  normalized_username TEXT,
  username            TEXT,
  profile_url         TEXT,
  -- Provenance: the import record of the latest active snapshot.
  source_record_id    BIGINT      REFERENCES public.giveaway_import_records(id) ON DELETE SET NULL,
  is_active           BOOLEAN     NOT NULL DEFAULT true,
  is_eligible         BOOLEAN     NOT NULL DEFAULT false,
  ineligible_reason   TEXT,
  total_entries       INTEGER     NOT NULL DEFAULT 0 CHECK (total_entries >= 0),
  rank_level          INTEGER,
  last_calculation_id UUID        REFERENCES public.giveaway_calculations(id) ON DELETE SET NULL,
  first_seen_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  excluded_at         TIMESTAMPTZ,
  excluded_by         UUID        REFERENCES public.profiles(id) ON DELETE SET NULL,
  exclusion_reason    TEXT,
  UNIQUE (giveaway_id, identity_key),
  CONSTRAINT giveaway_participants_social_username CHECK (
    source = 'krov' OR normalized_username IS NOT NULL
  ),
  CONSTRAINT giveaway_participants_exclusion CHECK (
    (excluded_at IS NULL) = (exclusion_reason IS NULL)
  ),
  CONSTRAINT giveaway_participants_ineligible_zero CHECK (is_eligible OR total_entries = 0)
);

CREATE INDEX IF NOT EXISTS giveaway_participants_list_idx
  ON public.giveaway_participants (giveaway_id, is_active, total_entries DESC);
CREATE INDEX IF NOT EXISTS giveaway_participants_user_idx
  ON public.giveaway_participants (user_id) WHERE user_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.giveaway_entry_ledger (
  id                BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  giveaway_id       UUID        NOT NULL REFERENCES public.giveaways(id) ON DELETE CASCADE,
  calculation_id    UUID        NOT NULL REFERENCES public.giveaway_calculations(id) ON DELETE CASCADE,
  participant_id    UUID        NOT NULL REFERENCES public.giveaway_participants(id) ON DELETE CASCADE,
  source            TEXT        NOT NULL CHECK (source IN ('krov', 'instagram', 'tiktok')),
  reason            TEXT        NOT NULL CHECK (reason IN ('source_base', 'purchase_bonus')),
  -- What produced it: krov_profile:<uuid> | import_batch:<uuid> | orders:<n>
  source_reference  TEXT        NOT NULL,
  entries           INTEGER     NOT NULL CHECK (entries > 0),
  validation_status TEXT        NOT NULL
                    CHECK (validation_status IN ('verified_account', 'verified_import', 'verified_orders')),
  details           JSONB       NOT NULL DEFAULT '{}'::jsonb,
  config_version    INTEGER     NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- One row per reason per participant per calculation: nothing is counted twice.
  UNIQUE (calculation_id, participant_id, reason),
  CONSTRAINT giveaway_entry_ledger_bonus_krov CHECK (reason <> 'purchase_bonus' OR source = 'krov')
);

CREATE INDEX IF NOT EXISTS giveaway_entry_ledger_participant_idx
  ON public.giveaway_entry_ledger (participant_id, calculation_id);


-- ────────────────────────────────────────────────────────────────────────────
-- 3. RLS + grants
-- ────────────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['giveaway_import_batches', 'giveaway_import_records', 'giveaway_calculations',
                           'giveaway_participants', 'giveaway_entry_ledger']
  LOOP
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
-- 4. Helpers
-- ────────────────────────────────────────────────────────────────────────────
-- The platform's active batch, or NULL.
CREATE OR REPLACE FUNCTION public.giveaway_active_batch(p_giveaway_id UUID, p_platform TEXT)
RETURNS UUID
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT id FROM public.giveaway_import_batches
   WHERE giveaway_id = p_giveaway_id AND platform = p_platform AND status = 'active';
$$;

-- Imports are accepted only while the campaign can still change.
CREATE OR REPLACE FUNCTION public.giveaway_assert_imports_open(p_g public.giveaways)
RETURNS VOID
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_g.status IN ('cancelled', 'drawn') THEN
    RAISE EXCEPTION 'giveaway_locked';
  END IF;
  IF now() >= p_g.ends_at THEN
    RAISE EXCEPTION 'giveaway_imports_closed';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.giveaway_active_batch(UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.giveaway_assert_imports_open(public.giveaways) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.giveaway_active_batch(UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.giveaway_assert_imports_open(public.giveaways) TO service_role;


-- ────────────────────────────────────────────────────────────────────────────
-- 5. Import RPCs (stage -> append chunks -> finalize preview -> apply/cancel)
-- ────────────────────────────────────────────────────────────────────────────
-- p_summary: { total_records, valid_records, invalid_records, duplicate_records,
--              file_reports: [...], issues: [...] } — computed server-side by
-- the import route (lib/giveaways/importParser.ts). p_failure_reason non-NULL
-- records a FAILED attempt (a file could not be read): audit only, no records.
CREATE OR REPLACE FUNCTION public.admin_stage_giveaway_import(
  p_giveaway_id      UUID,
  p_platform         TEXT,
  p_request_id       UUID,
  p_summary          JSONB,
  p_expected_records INTEGER,
  p_failure_reason   TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor    UUID := auth.uid();
  v_g        public.giveaways%ROWTYPE;
  v_existing public.giveaway_import_batches%ROWTYPE;
  v_id       UUID;
  v_failed   BOOLEAN := NULLIF(btrim(COALESCE(p_failure_reason, '')), '') IS NOT NULL;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'giveaway_forbidden';
  END IF;
  IF p_platform IS NULL OR p_platform NOT IN ('instagram', 'tiktok') THEN
    RAISE EXCEPTION 'import_invalid_platform';
  END IF;
  IF p_request_id IS NULL OR p_summary IS NULL OR jsonb_typeof(p_summary) <> 'object' THEN
    RAISE EXCEPTION 'import_invalid_payload';
  END IF;

  SELECT * INTO v_g FROM public.giveaways WHERE id = p_giveaway_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'giveaway_not_found';
  END IF;

  -- Retried request: same batch back, nothing new written.
  SELECT * INTO v_existing FROM public.giveaway_import_batches
   WHERE giveaway_id = p_giveaway_id AND request_id = p_request_id;
  IF FOUND THEN
    RETURN jsonb_build_object('batch_id', v_existing.id, 'status', v_existing.status, 'replayed', true);
  END IF;

  PERFORM public.giveaway_assert_imports_open(v_g);

  IF NOT v_failed THEN
    IF NOT EXISTS (SELECT 1 FROM public.giveaway_source_configs
                    WHERE giveaway_id = p_giveaway_id AND source = p_platform AND enabled) THEN
      RAISE EXCEPTION 'giveaway_source_disabled';
    END IF;
    IF p_expected_records IS NULL OR p_expected_records < 1 THEN
      -- An empty export must never replace a snapshot.
      RAISE EXCEPTION 'import_empty';
    END IF;
    IF p_expected_records > 200000 THEN
      RAISE EXCEPTION 'import_too_large';
    END IF;
  END IF;

  BEGIN
    INSERT INTO public.giveaway_import_batches (
      giveaway_id, platform, status, request_id, file_reports, issues, failure_reason,
      total_records, valid_records, invalid_records, duplicate_records, expected_records,
      created_by, closed_by, closed_at
    ) VALUES (
      p_giveaway_id, p_platform, CASE WHEN v_failed THEN 'failed' ELSE 'staging' END, p_request_id,
      COALESCE(p_summary -> 'file_reports', '[]'::jsonb),
      COALESCE(p_summary -> 'issues', '[]'::jsonb),
      CASE WHEN v_failed THEN left(btrim(p_failure_reason), 500) END,
      COALESCE((p_summary ->> 'total_records')::integer, 0),
      COALESCE((p_summary ->> 'valid_records')::integer, 0),
      COALESCE((p_summary ->> 'invalid_records')::integer, 0),
      COALESCE((p_summary ->> 'duplicate_records')::integer, 0),
      CASE WHEN v_failed THEN 0 ELSE p_expected_records END,
      v_actor,
      CASE WHEN v_failed THEN v_actor END,
      CASE WHEN v_failed THEN now() END
    ) RETURNING id INTO v_id;
  EXCEPTION WHEN check_violation OR invalid_text_representation OR numeric_value_out_of_range THEN
    RAISE EXCEPTION 'import_invalid_payload';
  END;

  IF v_failed THEN
    INSERT INTO public.giveaway_audit_log (giveaway_id, actor_id, action, details)
    VALUES (p_giveaway_id, v_actor, 'import.failed',
            jsonb_build_object('batch_id', v_id, 'platform', p_platform, 'reason', left(btrim(p_failure_reason), 500)));
  END IF;

  RETURN jsonb_build_object('batch_id', v_id, 'status', CASE WHEN v_failed THEN 'failed' ELSE 'staging' END,
                            'replayed', false);
END;
$$;

-- p_records: [{ "u": normalized, "d": display username, "h": profile url | null,
--               "t": ISO timestamp | null }], at most 5,000 per call.
CREATE OR REPLACE FUNCTION public.admin_append_giveaway_import_records(
  p_batch_id UUID,
  p_records  JSONB
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_batch    public.giveaway_import_batches%ROWTYPE;
  v_inserted INTEGER;
  v_host     TEXT;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'giveaway_forbidden';
  END IF;
  IF p_records IS NULL OR jsonb_typeof(p_records) <> 'array' OR jsonb_array_length(p_records) > 5000 THEN
    RAISE EXCEPTION 'import_invalid_payload';
  END IF;

  SELECT * INTO v_batch FROM public.giveaway_import_batches WHERE id = p_batch_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import_not_found';
  END IF;
  IF v_batch.status <> 'staging' THEN
    RAISE EXCEPTION 'import_not_staging';
  END IF;

  v_host := CASE v_batch.platform
              WHEN 'instagram' THEN '^https://(www\.)?instagram\.com/'
              ELSE '^https://(www\.)?tiktok\.com/@' END;

  BEGIN
    INSERT INTO public.giveaway_import_records (batch_id, normalized_username, username, profile_url, source_timestamp)
    SELECT p_batch_id, r ->> 'u', r ->> 'd',
           CASE WHEN (r ->> 'h') ~ v_host THEN r ->> 'h' END,
           (r ->> 't')::timestamptz
      FROM jsonb_array_elements(p_records) r
    ON CONFLICT (batch_id, normalized_username) DO NOTHING;
    GET DIAGNOSTICS v_inserted = ROW_COUNT;
  EXCEPTION WHEN check_violation OR not_null_violation OR invalid_datetime_format
                 OR datetime_field_overflow OR invalid_text_representation THEN
    RAISE EXCEPTION 'import_invalid_records';
  END;

  RETURN jsonb_build_object('batch_id', p_batch_id, 'inserted', v_inserted);
END;
$$;

-- Closes the staging phase: checks completeness, fingerprints the content and
-- computes the preview diff against the platform's current active snapshot.
CREATE OR REPLACE FUNCTION public.admin_finalize_giveaway_import(p_batch_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor  UUID := auth.uid();
  v_batch  public.giveaway_import_batches%ROWTYPE;
  v_g      public.giveaways%ROWTYPE;
  v_base   UUID;
  v_count  INTEGER;
  v_hash   TEXT;
  v_unch   INTEGER;
  v_added  INTEGER;
  v_upd    INTEGER;
  v_deact  INTEGER;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'giveaway_forbidden';
  END IF;

  SELECT * INTO v_batch FROM public.giveaway_import_batches WHERE id = p_batch_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import_not_found';
  END IF;
  -- Giveaway first, then batch: the same lock order as apply / recalculate.
  SELECT * INTO v_g FROM public.giveaways WHERE id = v_batch.giveaway_id FOR UPDATE;
  SELECT * INTO v_batch FROM public.giveaway_import_batches WHERE id = p_batch_id FOR UPDATE;
  IF v_batch.status <> 'staging' THEN
    RAISE EXCEPTION 'import_not_staging';
  END IF;
  PERFORM public.giveaway_assert_imports_open(v_g);

  SELECT count(*),
         md5(COALESCE(string_agg(normalized_username || '|' || username || '|' || COALESCE(profile_url, ''),
                                 E'\n' ORDER BY normalized_username), ''))
    INTO v_count, v_hash
    FROM public.giveaway_import_records WHERE batch_id = p_batch_id;

  IF v_count <> v_batch.expected_records OR v_count = 0 THEN
    UPDATE public.giveaway_import_batches
       SET status = 'failed', unique_records = v_count, closed_by = v_actor, closed_at = now(),
           failure_reason = format('incomplete upload: %s of %s records arrived', v_count, v_batch.expected_records)
     WHERE id = p_batch_id;
    INSERT INTO public.giveaway_audit_log (giveaway_id, actor_id, action, details)
    VALUES (v_g.id, v_actor, 'import.failed',
            jsonb_build_object('batch_id', p_batch_id, 'platform', v_batch.platform,
                               'reason', 'incomplete', 'received', v_count, 'expected', v_batch.expected_records));
    RETURN jsonb_build_object('batch_id', p_batch_id, 'status', 'failed', 'error', 'import_incomplete');
  END IF;

  v_base := public.giveaway_active_batch(v_g.id, v_batch.platform);

  SELECT count(*) FILTER (WHERE o.normalized_username IS NOT NULL
                            AND n.username = o.username
                            AND n.profile_url IS NOT DISTINCT FROM o.profile_url),
         count(*) FILTER (WHERE o.normalized_username IS NULL),
         count(*) FILTER (WHERE o.normalized_username IS NOT NULL
                            AND (n.username <> o.username OR n.profile_url IS DISTINCT FROM o.profile_url))
    INTO v_unch, v_added, v_upd
    FROM public.giveaway_import_records n
    LEFT JOIN public.giveaway_import_records o
      ON o.batch_id = v_base AND o.normalized_username = n.normalized_username
   WHERE n.batch_id = p_batch_id;

  SELECT count(*) INTO v_deact
    FROM public.giveaway_import_records o
   WHERE o.batch_id = v_base
     AND NOT EXISTS (SELECT 1 FROM public.giveaway_import_records n
                      WHERE n.batch_id = p_batch_id AND n.normalized_username = o.normalized_username);

  -- One open preview per platform: an older one is superseded by this one.
  UPDATE public.giveaway_import_batches
     SET status = 'cancelled', closed_by = v_actor, closed_at = now(),
         failure_reason = 'superseded by a newer preview'
   WHERE giveaway_id = v_g.id AND platform = v_batch.platform
     AND status = 'previewed' AND id <> p_batch_id;

  UPDATE public.giveaway_import_batches
     SET status = 'previewed', previewed_at = now(), base_batch_id = v_base,
         unique_records = v_count, content_hash = v_hash,
         diff_unchanged = v_unch, diff_added = v_added, diff_updated = v_upd, diff_deactivated = v_deact
   WHERE id = p_batch_id;

  RETURN jsonb_build_object(
    'batch_id', p_batch_id,
    'status', 'previewed',
    'base_batch_id', v_base,
    'unique_records', v_count,
    'unchanged', v_unch,
    'added', v_added,
    'updated', v_upd,
    'deactivated', v_deact,
    'identical', v_base IS NOT NULL AND v_hash = (SELECT content_hash FROM public.giveaway_import_batches WHERE id = v_base)
  );
END;
$$;

-- Confirm a preview: it becomes the platform's active snapshot, the previous
-- one is superseded (kept). p_expected_base_batch_id = the active batch the
-- admin saw in the preview (NULL when there was none).
CREATE OR REPLACE FUNCTION public.admin_apply_giveaway_import(
  p_batch_id               UUID,
  p_expected_base_batch_id UUID
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor  UUID := auth.uid();
  v_batch  public.giveaway_import_batches%ROWTYPE;
  v_g      public.giveaways%ROWTYPE;
  v_active public.giveaway_import_batches%ROWTYPE;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'giveaway_forbidden';
  END IF;

  SELECT * INTO v_batch FROM public.giveaway_import_batches WHERE id = p_batch_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import_not_found';
  END IF;
  SELECT * INTO v_g FROM public.giveaways WHERE id = v_batch.giveaway_id FOR UPDATE;
  SELECT * INTO v_batch FROM public.giveaway_import_batches WHERE id = p_batch_id FOR UPDATE;

  IF v_batch.status = 'active' THEN
    -- Double click / retry of a confirmation that already went through.
    RETURN jsonb_build_object('batch_id', v_batch.id, 'platform', v_batch.platform, 'replayed', true);
  END IF;
  IF v_batch.status <> 'previewed' THEN
    RAISE EXCEPTION 'import_not_previewed';
  END IF;
  PERFORM public.giveaway_assert_imports_open(v_g);

  SELECT * INTO v_active FROM public.giveaway_import_batches
   WHERE giveaway_id = v_g.id AND platform = v_batch.platform AND status = 'active'
   FOR UPDATE;

  -- Someone else confirmed another import since this preview was computed.
  IF v_active.id IS DISTINCT FROM v_batch.base_batch_id
     OR v_active.id IS DISTINCT FROM p_expected_base_batch_id THEN
    RAISE EXCEPTION 'import_stale';
  END IF;
  IF v_active.id IS NOT NULL AND v_active.content_hash = v_batch.content_hash THEN
    RAISE EXCEPTION 'import_identical';
  END IF;

  IF v_active.id IS NOT NULL THEN
    UPDATE public.giveaway_import_batches
       SET status = 'superseded', closed_by = v_actor, closed_at = now()
     WHERE id = v_active.id;
  END IF;

  UPDATE public.giveaway_import_batches
     SET status = 'active', applied_by = v_actor, applied_at = now()
   WHERE id = v_batch.id;

  INSERT INTO public.giveaway_audit_log (giveaway_id, actor_id, action, details)
  VALUES (v_g.id, v_actor, 'import.apply',
          jsonb_build_object('batch_id', v_batch.id, 'platform', v_batch.platform,
                             'replaced_batch_id', v_active.id, 'unique_records', v_batch.unique_records,
                             'added', v_batch.diff_added, 'updated', v_batch.diff_updated,
                             'deactivated', v_batch.diff_deactivated));

  RETURN jsonb_build_object('batch_id', v_batch.id, 'platform', v_batch.platform,
                            'replaced_batch_id', v_active.id, 'replayed', false);
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_cancel_giveaway_import(p_batch_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor UUID := auth.uid();
  v_batch public.giveaway_import_batches%ROWTYPE;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'giveaway_forbidden';
  END IF;
  SELECT * INTO v_batch FROM public.giveaway_import_batches WHERE id = p_batch_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'import_not_found';
  END IF;
  IF v_batch.status = 'cancelled' THEN
    RETURN jsonb_build_object('batch_id', p_batch_id, 'status', 'cancelled', 'replayed', true);
  END IF;
  IF v_batch.status NOT IN ('staging', 'previewed') THEN
    RAISE EXCEPTION 'import_not_cancellable';
  END IF;
  UPDATE public.giveaway_import_batches
     SET status = 'cancelled', closed_by = v_actor, closed_at = now()
   WHERE id = p_batch_id;
  INSERT INTO public.giveaway_audit_log (giveaway_id, actor_id, action, details)
  VALUES (v_batch.giveaway_id, v_actor, 'import.cancel',
          jsonb_build_object('batch_id', p_batch_id, 'platform', v_batch.platform));
  RETURN jsonb_build_object('batch_id', p_batch_id, 'status', 'cancelled', 'replayed', false);
END;
$$;


-- ────────────────────────────────────────────────────────────────────────────
-- 6. The participation engine (internal): result -> pg_temp table + hash
-- ────────────────────────────────────────────────────────────────────────────
-- Writes NOTHING persistent. Both the recalculation and the draw (part 3) call
-- it, so the draw can prove the calculation it snapshots is still current.
CREATE OR REPLACE FUNCTION public.giveaway_compute_result(p_giveaway_id UUID)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_g            public.giveaways%ROWTYPE;
  v_cfg_audience TEXT;
  v_levels       INTEGER[];
  v_krov         public.giveaway_source_configs%ROWTYPE;
  v_ig           public.giveaway_source_configs%ROWTYPE;
  v_tt           public.giveaway_source_configs%ROWTYPE;
  v_rule         public.giveaway_purchase_rules%ROWTYPE;
  v_from         TIMESTAMPTZ;
  v_to           TIMESTAMPTZ;
  v_ig_batch     UUID;
  v_tt_batch     UUID;
  v_hash         TEXT;
BEGIN
  SELECT * INTO v_g FROM public.giveaways WHERE id = p_giveaway_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'giveaway_not_found';
  END IF;

  v_cfg_audience := v_g.audience;
  SELECT COALESCE(array_agg(level_number), '{}') INTO v_levels
    FROM public.giveaway_eligible_levels WHERE giveaway_id = v_g.id;
  SELECT * INTO v_krov FROM public.giveaway_source_configs WHERE giveaway_id = v_g.id AND source = 'krov';
  SELECT * INTO v_ig   FROM public.giveaway_source_configs WHERE giveaway_id = v_g.id AND source = 'instagram';
  SELECT * INTO v_tt   FROM public.giveaway_source_configs WHERE giveaway_id = v_g.id AND source = 'tiktok';
  SELECT * INTO v_rule FROM public.giveaway_purchase_rules WHERE giveaway_id = v_g.id;
  v_ig_batch := public.giveaway_active_batch(v_g.id, 'instagram');
  v_tt_batch := public.giveaway_active_batch(v_g.id, 'tiktok');

  -- Purchase window; always closed at ends_at.
  v_from := CASE v_rule.period
              WHEN 'campaign' THEN v_g.starts_at
              WHEN 'custom'   THEN v_rule.period_from
              ELSE '-infinity'::timestamptz END;
  v_to   := CASE v_rule.period
              WHEN 'custom' THEN LEAST(v_rule.period_to, v_g.ends_at)
              ELSE v_g.ends_at END;

  CREATE TEMP TABLE IF NOT EXISTS giveaway_calc_result (
    identity_key        TEXT PRIMARY KEY,
    source              TEXT NOT NULL,
    user_id             UUID,
    normalized_username TEXT,
    username            TEXT,
    profile_url         TEXT,
    source_record_id    BIGINT,
    is_eligible         BOOLEAN NOT NULL,
    ineligible_reason   TEXT,
    rank_level          INTEGER,
    base_entries        INTEGER NOT NULL,
    base_reference      TEXT NOT NULL,
    base_validation     TEXT NOT NULL,
    bonus_entries       INTEGER NOT NULL DEFAULT 0,
    bonus_details       JSONB
  ) ON COMMIT DROP;
  TRUNCATE pg_temp.giveaway_calc_result;

  -- ── KROV identities ──────────────────────────────────────────────────────
  IF COALESCE(v_krov.enabled, false) THEN
    INSERT INTO pg_temp.giveaway_calc_result (
      identity_key, source, user_id, is_eligible, ineligible_reason, rank_level,
      base_entries, base_reference, base_validation, bonus_entries, bonus_details)
    WITH accounts AS (
      SELECT p.id AS user_id,
             p.role::text AS role,
             u.email_confirmed_at,
             u.banned_until,
             u.deleted_at,
             u.created_at AS registered_at,
             COALESCE((to_jsonb(u) ->> 'is_anonymous')::boolean, false) AS is_anonymous,
             (SELECT l.level_number FROM public.levels l
               WHERE l.required_xp <= p.experience_points
               ORDER BY l.required_xp DESC LIMIT 1) AS rank_level
        FROM public.profiles p
        JOIN auth.users u ON u.id = p.id
    ),
    judged AS (
      SELECT k.*,
             CASE
               WHEN k.deleted_at IS NOT NULL THEN 'account_deleted'
               WHEN k.banned_until IS NOT NULL AND k.banned_until > now() THEN 'account_suspended'
               WHEN k.is_anonymous THEN 'anonymous_account'
               WHEN k.role = 'admin' THEN 'staff_account'
               WHEN v_g.require_verified_email AND k.email_confirmed_at IS NULL THEN 'email_unverified'
               WHEN k.registered_at >= v_g.ends_at THEN 'registered_after_end'
               WHEN v_cfg_audience = 'ranks' AND NOT COALESCE(k.rank_level = ANY (v_levels), false) THEN 'rank_not_eligible'
               ELSE NULL
             END AS reason
        FROM accounts k
    ),
    purchases AS (
      SELECT o.user_id,
             count(*)::bigint                                         AS order_count,
             floor(sum(GREATEST(o.subtotal - o.discount, 0)))::bigint AS order_amount,
             COALESCE(sum(e.xp_earned), 0)::bigint                    AS order_xp
        FROM public.orders o
        LEFT JOIN public.profile_experience_events e
          ON e.order_id = o.id AND e.user_id = o.user_id
       WHERE COALESCE(v_rule.enabled, false)
         AND o.user_id IS NOT NULL
         AND o.order_status = ANY (v_rule.eligible_statuses)
         AND o.payment_status NOT IN ('failed', 'refunded')
         AND (v_rule.count_wholesale_orders OR NOT o.is_wholesale_order)
         AND o.created_at >= v_from
         AND o.created_at <  v_to
       GROUP BY o.user_id
    ),
    scored AS (
      SELECT j.*, pu.order_count, pu.order_amount, pu.order_xp,
             CASE v_rule.metric
               WHEN 'order_amount' THEN pu.order_amount
               WHEN 'order_xp'     THEN pu.order_xp
               ELSE pu.order_count
             END AS metric_value
        FROM judged j
        LEFT JOIN purchases pu ON pu.user_id = j.user_id
    ),
    tiered AS (
      SELECT s.*,
             (SELECT t.min_value FROM public.giveaway_purchase_tiers t
               WHERE t.giveaway_id = v_g.id AND t.min_value <= s.metric_value
               ORDER BY t.min_value DESC LIMIT 1) AS tier_min,
             (SELECT t.entries FROM public.giveaway_purchase_tiers t
               WHERE t.giveaway_id = v_g.id AND t.min_value <= s.metric_value
               ORDER BY t.min_value DESC LIMIT 1) AS tier_entries
        FROM scored s
    )
    SELECT 'krov:' || t.user_id::text, 'krov', t.user_id,
           t.reason IS NULL, t.reason, t.rank_level,
           v_krov.base_entries, 'krov_profile:' || t.user_id::text, 'verified_account',
           CASE WHEN t.reason IS NULL AND COALESCE(v_rule.enabled, false) AND t.tier_entries IS NOT NULL
                THEN LEAST(t.tier_entries, COALESCE(v_rule.max_entries, t.tier_entries))
                ELSE 0 END,
           CASE WHEN t.reason IS NULL AND COALESCE(v_rule.enabled, false) AND t.tier_entries IS NOT NULL
                THEN jsonb_build_object(
                       'metric', v_rule.metric,
                       'metric_value', t.metric_value,
                       'orders', t.order_count,
                       'amount_crc', t.order_amount,
                       'xp', t.order_xp,
                       'tier_min', t.tier_min,
                       'tier_entries', t.tier_entries,
                       'capped', v_rule.max_entries IS NOT NULL AND t.tier_entries > v_rule.max_entries,
                       'period_from', CASE WHEN v_from = '-infinity'::timestamptz THEN NULL ELSE v_from END,
                       'period_to', v_to)
           END
      FROM tiered t;
  END IF;

  -- ── Imported social identities (never purchase history, never rank) ──────
  IF COALESCE(v_ig.enabled, false) AND v_ig_batch IS NOT NULL THEN
    INSERT INTO pg_temp.giveaway_calc_result (
      identity_key, source, normalized_username, username, profile_url, source_record_id,
      is_eligible, ineligible_reason, base_entries, base_reference, base_validation)
    SELECT 'instagram:' || r.normalized_username, 'instagram', r.normalized_username, r.username,
           r.profile_url, r.id,
           v_cfg_audience = 'public',
           CASE WHEN v_cfg_audience <> 'public' THEN 'audience_requires_krov_account' END,
           v_ig.base_entries, 'import_batch:' || v_ig_batch::text, 'verified_import'
      FROM public.giveaway_import_records r
     WHERE r.batch_id = v_ig_batch;
  END IF;

  IF COALESCE(v_tt.enabled, false) AND v_tt_batch IS NOT NULL THEN
    INSERT INTO pg_temp.giveaway_calc_result (
      identity_key, source, normalized_username, username, profile_url, source_record_id,
      is_eligible, ineligible_reason, base_entries, base_reference, base_validation)
    SELECT 'tiktok:' || r.normalized_username, 'tiktok', r.normalized_username, r.username,
           r.profile_url, r.id,
           v_cfg_audience = 'public',
           CASE WHEN v_cfg_audience <> 'public' THEN 'audience_requires_krov_account' END,
           v_tt.base_entries, 'import_batch:' || v_tt_batch::text, 'verified_import'
      FROM public.giveaway_import_records r
     WHERE r.batch_id = v_tt_batch;
  END IF;

  -- Fingerprint: configuration version + snapshots + every row that matters.
  SELECT md5(
           v_g.config_version::text || '|' || COALESCE(v_ig_batch::text, '-') || '|' || COALESCE(v_tt_batch::text, '-')
           || E'\n' ||
           COALESCE(string_agg(concat_ws('|', c.identity_key, c.is_eligible, COALESCE(c.ineligible_reason, ''),
                                         COALESCE(c.rank_level::text, ''), c.base_entries, c.bonus_entries,
                                         COALESCE(c.username, ''), COALESCE(c.profile_url, ''),
                                         COALESCE(c.bonus_details::text, '')),
                               E'\n' ORDER BY c.identity_key), ''))
    INTO v_hash
    FROM pg_temp.giveaway_calc_result c;

  RETURN v_hash;
END;
$$;

REVOKE ALL ON FUNCTION public.giveaway_compute_result(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.giveaway_compute_result(UUID) TO service_role;


-- ────────────────────────────────────────────────────────────────────────────
-- 7. admin_recalculate_giveaway
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_recalculate_giveaway(p_giveaway_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor   UUID := auth.uid();
  v_g       public.giveaways%ROWTYPE;
  v_hash    TEXT;
  v_latest  public.giveaway_calculations%ROWTYPE;
  v_calc_id UUID;
  v_ig      UUID;
  v_tt      UUID;
  v_stats   RECORD;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'giveaway_forbidden';
  END IF;

  -- Serializes with imports, exclusions and the draw on this giveaway.
  SELECT * INTO v_g FROM public.giveaways WHERE id = p_giveaway_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'giveaway_not_found';
  END IF;
  IF v_g.status IN ('cancelled', 'drawn') THEN
    RAISE EXCEPTION 'giveaway_locked';
  END IF;

  v_hash := public.giveaway_compute_result(v_g.id);
  v_ig   := public.giveaway_active_batch(v_g.id, 'instagram');
  v_tt   := public.giveaway_active_batch(v_g.id, 'tiktok');

  SELECT * INTO v_latest FROM public.giveaway_calculations
   WHERE giveaway_id = v_g.id ORDER BY seq DESC LIMIT 1;

  -- Unchanged inputs and configuration: nothing new is written.
  IF v_latest.id IS NOT NULL AND v_latest.result_hash = v_hash THEN
    UPDATE public.giveaway_calculations SET last_confirmed_at = clock_timestamp() WHERE id = v_latest.id;
    RETURN jsonb_build_object(
      'calculation_id', v_latest.id, 'changed', false,
      'participant_count', v_latest.participant_count, 'eligible_count', v_latest.eligible_count,
      'total_entries', v_latest.total_entries);
  END IF;

  SELECT count(*)                                                        AS participants,
         count(*) FILTER (WHERE is_eligible)                             AS eligible,
         count(*) FILTER (WHERE NOT is_eligible)                         AS ineligible,
         COALESCE(sum(base_entries + bonus_entries) FILTER (WHERE is_eligible), 0) AS entries,
         count(*) FILTER (WHERE source = 'krov')                         AS krov,
         count(*) FILTER (WHERE source = 'instagram')                    AS instagram,
         count(*) FILTER (WHERE source = 'tiktok')                       AS tiktok
    INTO v_stats
    FROM pg_temp.giveaway_calc_result;

  INSERT INTO public.giveaway_calculations (
    giveaway_id, config_version, config_snapshot, instagram_batch_id, tiktok_batch_id, result_hash,
    participant_count, eligible_count, ineligible_count, total_entries,
    krov_count, instagram_count, tiktok_count, calculated_by
  ) VALUES (
    v_g.id, v_g.config_version, public.giveaway_engine_config(v_g.id), v_ig, v_tt, v_hash,
    v_stats.participants, v_stats.eligible, v_stats.ineligible, v_stats.entries,
    v_stats.krov, v_stats.instagram, v_stats.tiktok, v_actor
  ) RETURNING id INTO v_calc_id;

  INSERT INTO public.giveaway_participants AS gp (
    giveaway_id, source, identity_key, user_id, normalized_username, username, profile_url,
    source_record_id, is_active, is_eligible, ineligible_reason, total_entries, rank_level,
    last_calculation_id, updated_at)
  SELECT v_g.id, c.source, c.identity_key, c.user_id, c.normalized_username, c.username, c.profile_url,
         c.source_record_id, true, c.is_eligible, c.ineligible_reason,
         CASE WHEN c.is_eligible THEN c.base_entries + c.bonus_entries ELSE 0 END,
         c.rank_level, v_calc_id, now()
    FROM pg_temp.giveaway_calc_result c
  ON CONFLICT (giveaway_id, identity_key) DO UPDATE SET
    user_id = EXCLUDED.user_id,
    username = EXCLUDED.username,
    profile_url = EXCLUDED.profile_url,
    source_record_id = EXCLUDED.source_record_id,
    is_active = true,
    is_eligible = EXCLUDED.is_eligible,
    ineligible_reason = EXCLUDED.ineligible_reason,
    total_entries = EXCLUDED.total_entries,
    rank_level = EXCLUDED.rank_level,
    last_calculation_id = EXCLUDED.last_calculation_id,
    updated_at = EXCLUDED.updated_at;

  -- Identities the sources no longer produce: kept, deactivated, explained.
  UPDATE public.giveaway_participants gp
     SET is_active = false,
         is_eligible = false,
         ineligible_reason = CASE
           WHEN NOT COALESCE((SELECT s.enabled FROM public.giveaway_source_configs s
                               WHERE s.giveaway_id = gp.giveaway_id AND s.source = gp.source), false)
             THEN 'source_disabled'
           ELSE 'not_in_current_sources' END,
         total_entries = 0,
         last_calculation_id = v_calc_id,
         updated_at = now()
   WHERE gp.giveaway_id = v_g.id
     AND NOT EXISTS (SELECT 1 FROM pg_temp.giveaway_calc_result c WHERE c.identity_key = gp.identity_key);

  INSERT INTO public.giveaway_entry_ledger (
    giveaway_id, calculation_id, participant_id, source, reason, source_reference,
    entries, validation_status, details, config_version)
  SELECT v_g.id, v_calc_id, gp.id, c.source, 'source_base', c.base_reference,
         c.base_entries, c.base_validation,
         jsonb_strip_nulls(jsonb_build_object('rank_level', c.rank_level)), v_g.config_version
    FROM pg_temp.giveaway_calc_result c
    JOIN public.giveaway_participants gp ON gp.giveaway_id = v_g.id AND gp.identity_key = c.identity_key
   WHERE c.is_eligible
  UNION ALL
  SELECT v_g.id, v_calc_id, gp.id, c.source, 'purchase_bonus',
         'orders:' || COALESCE(c.bonus_details ->> 'orders', '0'),
         c.bonus_entries, 'verified_orders', c.bonus_details, v_g.config_version
    FROM pg_temp.giveaway_calc_result c
    JOIN public.giveaway_participants gp ON gp.giveaway_id = v_g.id AND gp.identity_key = c.identity_key
   WHERE c.is_eligible AND c.bonus_entries > 0 AND c.source = 'krov';

  INSERT INTO public.giveaway_audit_log (giveaway_id, actor_id, action, details)
  VALUES (v_g.id, v_actor, 'participants.recalculate',
          jsonb_build_object('calculation_id', v_calc_id, 'config_version', v_g.config_version,
                             'participants', v_stats.participants, 'eligible', v_stats.eligible,
                             'total_entries', v_stats.entries,
                             'instagram_batch_id', v_ig, 'tiktok_batch_id', v_tt));

  RETURN jsonb_build_object(
    'calculation_id', v_calc_id, 'changed', true,
    'participant_count', v_stats.participants, 'eligible_count', v_stats.eligible,
    'total_entries', v_stats.entries);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_recalculate_giveaway(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_recalculate_giveaway(UUID) TO authenticated, service_role;


-- ────────────────────────────────────────────────────────────────────────────
-- 8. Exclusions (explicit reason, recorded admin; reversible, both audited)
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_set_giveaway_participant_exclusion(
  p_participant_id UUID,
  p_excluded       BOOLEAN,
  p_reason         TEXT
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor  UUID := auth.uid();
  v_p      public.giveaway_participants%ROWTYPE;
  v_g      public.giveaways%ROWTYPE;
  v_reason TEXT := NULLIF(btrim(COALESCE(p_reason, '')), '');
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'giveaway_forbidden';
  END IF;
  IF p_excluded IS NULL OR v_reason IS NULL OR char_length(v_reason) NOT BETWEEN 5 AND 500 THEN
    RAISE EXCEPTION 'giveaway_reason_required';
  END IF;

  SELECT * INTO v_p FROM public.giveaway_participants WHERE id = p_participant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'participant_not_found';
  END IF;
  SELECT * INTO v_g FROM public.giveaways WHERE id = v_p.giveaway_id FOR UPDATE;
  IF v_g.status IN ('cancelled', 'drawn') THEN
    RAISE EXCEPTION 'giveaway_locked';
  END IF;
  SELECT * INTO v_p FROM public.giveaway_participants WHERE id = p_participant_id FOR UPDATE;

  IF p_excluded = (v_p.excluded_at IS NOT NULL) THEN
    RAISE EXCEPTION 'participant_exclusion_unchanged';
  END IF;

  UPDATE public.giveaway_participants
     SET excluded_at      = CASE WHEN p_excluded THEN now() END,
         excluded_by      = CASE WHEN p_excluded THEN v_actor END,
         exclusion_reason = CASE WHEN p_excluded THEN v_reason END,
         updated_at       = now()
   WHERE id = v_p.id;

  INSERT INTO public.giveaway_audit_log (giveaway_id, actor_id, action, details)
  VALUES (v_g.id, v_actor, CASE WHEN p_excluded THEN 'participant.exclude' ELSE 'participant.reinstate' END,
          jsonb_build_object('participant_id', v_p.id, 'identity_key', v_p.identity_key,
                             'reason', v_reason, 'previous_reason', v_p.exclusion_reason,
                             'entries', v_p.total_entries));

  RETURN jsonb_build_object('participant_id', v_p.id, 'excluded', p_excluded);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_set_giveaway_participant_exclusion(UUID, BOOLEAN, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_set_giveaway_participant_exclusion(UUID, BOOLEAN, TEXT) TO authenticated, service_role;


-- ────────────────────────────────────────────────────────────────────────────
-- 9. Admin reads: list (paginated, filtered), one participant, overview
-- ────────────────────────────────────────────────────────────────────────────
-- p_eligibility: all | eligible | ineligible | excluded | inactive
-- p_reason:      NULL | purchase_bonus  (has a purchase bonus)
CREATE OR REPLACE FUNCTION public.admin_list_giveaway_participants(
  p_giveaway_id UUID,
  p_source      TEXT    DEFAULT NULL,
  p_search      TEXT    DEFAULT NULL,
  p_eligibility TEXT    DEFAULT 'all',
  p_min_entries INTEGER DEFAULT NULL,
  p_reason      TEXT    DEFAULT NULL,
  p_limit       INTEGER DEFAULT 20,
  p_offset      INTEGER DEFAULT 0
) RETURNS TABLE (
  id                UUID,
  source            TEXT,
  identity_key      TEXT,
  user_id           UUID,
  email             TEXT,
  full_name         TEXT,
  username          TEXT,
  profile_url       TEXT,
  is_active         BOOLEAN,
  is_eligible       BOOLEAN,
  ineligible_reason TEXT,
  total_entries     INTEGER,
  base_entries      INTEGER,
  bonus_entries     INTEGER,
  rank_level        INTEGER,
  excluded_at       TIMESTAMPTZ,
  exclusion_reason  TEXT,
  updated_at        TIMESTAMPTZ,
  total_count       BIGINT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_search  TEXT := NULLIF(btrim(COALESCE(p_search, '')), '');
  v_pattern TEXT;
  v_limit   INTEGER := LEAST(GREATEST(COALESCE(p_limit, 20), 1), 1000);
  v_offset  INTEGER := GREATEST(COALESCE(p_offset, 0), 0);
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'giveaway_forbidden';
  END IF;
  IF v_search IS NOT NULL THEN
    v_pattern := '%' || replace(replace(replace(v_search, '\', '\\'), '%', '\%'), '_', '\_') || '%';
  END IF;

  RETURN QUERY
  SELECT gp.id, gp.source, gp.identity_key, gp.user_id,
         u.email::text, pr.full_name, gp.username, gp.profile_url,
         gp.is_active, gp.is_eligible, gp.ineligible_reason, gp.total_entries,
         COALESCE(l.base, 0)::integer, COALESCE(l.bonus, 0)::integer,
         gp.rank_level, gp.excluded_at, gp.exclusion_reason, gp.updated_at,
         count(*) OVER ()
    FROM public.giveaway_participants gp
    LEFT JOIN auth.users u ON u.id = gp.user_id
    LEFT JOIN public.profiles pr ON pr.id = gp.user_id
    LEFT JOIN LATERAL (
      SELECT sum(e.entries) FILTER (WHERE e.reason = 'source_base')    AS base,
             sum(e.entries) FILTER (WHERE e.reason = 'purchase_bonus') AS bonus
        FROM public.giveaway_entry_ledger e
       WHERE e.participant_id = gp.id AND e.calculation_id = gp.last_calculation_id
    ) l ON TRUE
   WHERE gp.giveaway_id = p_giveaway_id
     AND (p_source IS NULL OR gp.source = p_source)
     AND (v_pattern IS NULL
          OR gp.normalized_username ILIKE v_pattern
          OR u.email ILIKE v_pattern
          OR pr.full_name ILIKE v_pattern)
     AND CASE COALESCE(p_eligibility, 'all')
           WHEN 'eligible'   THEN gp.is_active AND gp.is_eligible AND gp.excluded_at IS NULL
           WHEN 'ineligible' THEN gp.is_active AND NOT gp.is_eligible
           WHEN 'excluded'   THEN gp.excluded_at IS NOT NULL
           WHEN 'inactive'   THEN NOT gp.is_active
           ELSE TRUE
         END
     AND (p_min_entries IS NULL OR gp.total_entries >= p_min_entries)
     AND (p_reason IS NULL OR (p_reason = 'purchase_bonus' AND COALESCE(l.bonus, 0) > 0))
   ORDER BY gp.is_active DESC, gp.total_entries DESC, gp.identity_key
   LIMIT v_limit OFFSET v_offset;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_list_giveaway_participants(UUID, TEXT, TEXT, TEXT, INTEGER, TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_list_giveaway_participants(UUID, TEXT, TEXT, TEXT, INTEGER, TEXT, INTEGER, INTEGER) TO authenticated, service_role;

-- Everything that explains one participant's total.
CREATE OR REPLACE FUNCTION public.admin_get_giveaway_participant(p_participant_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_p   public.giveaway_participants%ROWTYPE;
  v_out JSONB;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'giveaway_forbidden';
  END IF;
  SELECT * INTO v_p FROM public.giveaway_participants WHERE id = p_participant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'participant_not_found';
  END IF;

  SELECT jsonb_build_object(
    'participant', to_jsonb(v_p),
    'email', (SELECT u.email FROM auth.users u WHERE u.id = v_p.user_id),
    'full_name', (SELECT pr.full_name FROM public.profiles pr WHERE pr.id = v_p.user_id),
    'excluded_by_name', (SELECT pr.full_name FROM public.profiles pr WHERE pr.id = v_p.excluded_by),
    'ledger', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'reason', e.reason, 'source', e.source, 'source_reference', e.source_reference,
               'entries', e.entries, 'validation_status', e.validation_status,
               'details', e.details, 'config_version', e.config_version, 'created_at', e.created_at)
             ORDER BY e.reason DESC)
        FROM public.giveaway_entry_ledger e
       WHERE e.participant_id = v_p.id AND e.calculation_id = v_p.last_calculation_id), '[]'::jsonb),
    'history', COALESCE((
      SELECT jsonb_agg(h ORDER BY h.calculated_at DESC)
        FROM (
          SELECT c.id AS calculation_id, c.calculated_at, c.config_version,
                 COALESCE((SELECT sum(e.entries) FROM public.giveaway_entry_ledger e
                            WHERE e.calculation_id = c.id AND e.participant_id = v_p.id), 0) AS entries
            FROM public.giveaway_calculations c
           WHERE c.giveaway_id = v_p.giveaway_id
           ORDER BY c.seq DESC
           LIMIT 10
        ) h), '[]'::jsonb),
    'audit', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('action', a.action, 'details', a.details,
                                          'created_at', a.created_at,
                                          'actor_name', (SELECT pr.full_name FROM public.profiles pr WHERE pr.id = a.actor_id))
             ORDER BY a.created_at DESC)
        FROM public.giveaway_audit_log a
       WHERE a.giveaway_id = v_p.giveaway_id
         AND a.action IN ('participant.exclude', 'participant.reinstate')
         AND a.details ->> 'participant_id' = v_p.id::text), '[]'::jsonb)
  ) INTO v_out;

  RETURN v_out;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_get_giveaway_participant(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_get_giveaway_participant(UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.giveaway_batch_summary(p_batch public.giveaway_import_batches)
RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT CASE WHEN p_batch.id IS NULL THEN NULL ELSE jsonb_build_object(
    'id', p_batch.id, 'platform', p_batch.platform, 'status', p_batch.status,
    'created_at', p_batch.created_at, 'previewed_at', p_batch.previewed_at,
    'applied_at', p_batch.applied_at, 'closed_at', p_batch.closed_at,
    'base_batch_id', p_batch.base_batch_id,
    'failure_reason', p_batch.failure_reason,
    'total_records', p_batch.total_records, 'valid_records', p_batch.valid_records,
    'invalid_records', p_batch.invalid_records, 'duplicate_records', p_batch.duplicate_records,
    'unique_records', p_batch.unique_records,
    'unchanged', p_batch.diff_unchanged, 'added', p_batch.diff_added,
    'updated', p_batch.diff_updated, 'deactivated', p_batch.diff_deactivated,
    'file_reports', p_batch.file_reports, 'issues', p_batch.issues,
    'identical', p_batch.base_batch_id IS NOT NULL AND p_batch.content_hash IS NOT NULL
                 AND p_batch.content_hash = (SELECT b.content_hash FROM public.giveaway_import_batches b
                                              WHERE b.id = p_batch.base_batch_id)
  ) END;
$$;

REVOKE ALL ON FUNCTION public.giveaway_batch_summary(public.giveaway_import_batches) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.giveaway_batch_summary(public.giveaway_import_batches) TO service_role;

CREATE OR REPLACE FUNCTION public.admin_get_giveaway_participants_overview(p_giveaway_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_g      public.giveaways%ROWTYPE;
  v_calc   public.giveaway_calculations%ROWTYPE;
  v_ig     UUID;
  v_tt     UUID;
  v_totals JSONB;
  v_imports JSONB := '{}'::jsonb;
  v_platform TEXT;
  v_active public.giveaway_import_batches%ROWTYPE;
  v_pending public.giveaway_import_batches%ROWTYPE;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'giveaway_forbidden';
  END IF;
  SELECT * INTO v_g FROM public.giveaways WHERE id = p_giveaway_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'giveaway_not_found';
  END IF;

  SELECT * INTO v_calc FROM public.giveaway_calculations
   WHERE giveaway_id = v_g.id ORDER BY seq DESC LIMIT 1;
  v_ig := public.giveaway_active_batch(v_g.id, 'instagram');
  v_tt := public.giveaway_active_batch(v_g.id, 'tiktok');

  SELECT jsonb_build_object(
           'identities', count(*) FILTER (WHERE is_active),
           'eligible', count(*) FILTER (WHERE is_active AND is_eligible AND excluded_at IS NULL),
           'ineligible', count(*) FILTER (WHERE is_active AND NOT is_eligible),
           'excluded', count(*) FILTER (WHERE excluded_at IS NOT NULL),
           'inactive', count(*) FILTER (WHERE NOT is_active),
           'entries', COALESCE(sum(total_entries) FILTER (WHERE is_active AND is_eligible AND excluded_at IS NULL), 0),
           'krov', count(*) FILTER (WHERE is_active AND source = 'krov'),
           'instagram', count(*) FILTER (WHERE is_active AND source = 'instagram'),
           'tiktok', count(*) FILTER (WHERE is_active AND source = 'tiktok'))
    INTO v_totals
    FROM public.giveaway_participants WHERE giveaway_id = v_g.id;

  FOREACH v_platform IN ARRAY ARRAY['instagram', 'tiktok'] LOOP
    v_active := NULL;
    v_pending := NULL;
    SELECT * INTO v_active FROM public.giveaway_import_batches
     WHERE giveaway_id = v_g.id AND platform = v_platform AND status = 'active';
    SELECT * INTO v_pending FROM public.giveaway_import_batches
     WHERE giveaway_id = v_g.id AND platform = v_platform AND status IN ('previewed', 'staging')
     ORDER BY created_at DESC LIMIT 1;
    v_imports := v_imports || jsonb_build_object(v_platform, jsonb_build_object(
      'active', public.giveaway_batch_summary(v_active),
      'pending', public.giveaway_batch_summary(v_pending)));
  END LOOP;

  RETURN jsonb_build_object(
    'giveaway', jsonb_build_object(
      'id', v_g.id, 'status', v_g.status, 'config_version', v_g.config_version,
      'starts_at', v_g.starts_at, 'ends_at', v_g.ends_at,
      'effective_status', public.giveaway_effective_status(v_g.status, v_g.starts_at, v_g.ends_at, now()),
      'imports_open', v_g.status IN ('draft', 'published') AND now() < v_g.ends_at,
      'recalculation_open', v_g.status IN ('draft', 'published')),
    'sources', COALESCE((SELECT jsonb_object_agg(s.source, jsonb_build_object('enabled', s.enabled, 'base_entries', s.base_entries))
                           FROM public.giveaway_source_configs s WHERE s.giveaway_id = v_g.id), '{}'::jsonb),
    'totals', v_totals,
    'calculation', CASE WHEN v_calc.id IS NULL THEN NULL ELSE jsonb_build_object(
      'id', v_calc.id, 'calculated_at', v_calc.calculated_at, 'last_confirmed_at', v_calc.last_confirmed_at,
      'config_version', v_calc.config_version, 'participant_count', v_calc.participant_count,
      'eligible_count', v_calc.eligible_count, 'total_entries', v_calc.total_entries,
      'stale_config', v_calc.config_version <> v_g.config_version,
      'stale_imports', v_calc.instagram_batch_id IS DISTINCT FROM v_ig OR v_calc.tiktok_batch_id IS DISTINCT FROM v_tt)
    END,
    'imports', v_imports,
    'history', COALESCE((
      SELECT jsonb_agg(public.giveaway_batch_summary(x.batch) - 'issues' ORDER BY x.created_at DESC)
        FROM (SELECT b AS batch, b.created_at FROM public.giveaway_import_batches b
               WHERE b.giveaway_id = v_g.id ORDER BY b.created_at DESC LIMIT 20) x), '[]'::jsonb)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_get_giveaway_participants_overview(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_get_giveaway_participants_overview(UUID) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.admin_stage_giveaway_import(UUID, TEXT, UUID, JSONB, INTEGER, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_append_giveaway_import_records(UUID, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_finalize_giveaway_import(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_apply_giveaway_import(UUID, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_cancel_giveaway_import(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_stage_giveaway_import(UUID, TEXT, UUID, JSONB, INTEGER, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_append_giveaway_import_records(UUID, JSONB) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_finalize_giveaway_import(UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_apply_giveaway_import(UUID, UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_cancel_giveaway_import(UUID) TO authenticated, service_role;

COMMIT;


-- ============================================================================
-- VERIFICATION (read-only)
-- ============================================================================
-- 1. Five new tables with RLS and one admin-read policy each:
--   SELECT c.relname, c.relrowsecurity FROM pg_class c
--    WHERE c.relnamespace = 'public'::regnamespace
--      AND c.relname IN ('giveaway_import_batches','giveaway_import_records',
--                        'giveaway_calculations','giveaway_participants','giveaway_entry_ledger');
--
-- 2. One active snapshot per platform is enforced:
--   SELECT indexdef FROM pg_indexes WHERE indexname = 'giveaway_import_batches_one_active';
--
-- 3. The engine is NOT an API (all false), the admin RPCs are callable by
--    authenticated only:
--   SELECT p.proname, has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
--          has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth
--     FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
--      AND (p.proname LIKE 'giveaway_%' OR p.proname LIKE 'admin_%giveaway%') ORDER BY 1;
--
-- 4. Ledger invariant (should return 0 rows): a participant's total equals the
--    sum of its latest calculation's ledger rows.
--   SELECT gp.id FROM public.giveaway_participants gp
--    WHERE gp.total_entries <> COALESCE((SELECT sum(e.entries) FROM public.giveaway_entry_ledger e
--                                         WHERE e.participant_id = gp.id
--                                           AND e.calculation_id = gp.last_calculation_id), 0);
