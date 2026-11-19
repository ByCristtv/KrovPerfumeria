-- ============================================================================
-- 20261118000100_giveaways_core.sql
-- Sorteos (giveaways), part 1 of 3: the campaign itself and its configuration.
--
-- WHAT THIS MIGRATION CREATES
--   giveaways                  one row per campaign (presentation + lifecycle +
--                              audience + display order + config_version)
--   giveaway_eligible_levels   ranks allowed when audience = 'ranks'
--                              (FK to public.levels — ranks are never copied)
--   giveaway_source_configs    KROV / Instagram / TikTok: enabled + base entries
--   giveaway_purchase_rules    purchase-bonus rule (one per giveaway)
--   giveaway_purchase_tiers    "from N (purchases | colones | XP) -> M entries"
--   giveaway_steps             public, ordered participation steps
--   giveaway_audit_log         append-only trail of every admin change
--   storage bucket giveaway-images (public read, admin-only writes)
--   giveaway_effective_status() / giveaway_is_public()   derived lifecycle
--   giveaway_engine_config()   the configuration the participation engine reads
--   admin_save_giveaway(uuid, jsonb, timestamptz)        atomic create / edit
--   admin_set_giveaway_status(uuid, text, timestamptz, text)
--                                                        publish / schedule /
--                                                        unpublish / cancel
--
-- LIFECYCLE (never stored as a date-driven status, so no cron can fail it)
--   stored status   draft | published | cancelled | drawn
--   effective       draft | scheduled (now < starts_at) | active | ended
--                   (now >= ends_at) | drawn | cancelled
--   publicly visible  status <> 'draft' AND published_at <= now()
--                     (published_at in the future = scheduled publication)
--
-- AUDIENCE vs VISIBILITY
--   Every published giveaway is visible to everyone. `audience` only decides
--   who can QUALIFY:  public | registered (KROV accounts) | ranks (KROV accounts
--   at one of giveaway_eligible_levels). Instagram / TikTok identities are never
--   linked to KROV accounts, so they cannot satisfy 'registered' or 'ranks':
--   those audiences require the social sources to be disabled (enforced here).
--
-- config_version increases whenever anything the participation engine reads
-- changes (dates, audience, sources, purchase rule, tiers). Calculations and
-- draws (parts 2 and 3) record the version they used.
--
-- Error contract: RAISE EXCEPTION '<code>[:detail]', parsed ONLY by
-- lib/giveaways/errors.ts — change both together.
--
-- Depends on: public.is_admin(), public.profiles, public.levels
--             (20261005000100 / 20261109000200).
-- Idempotent: safe to re-run in the Supabase SQL editor. One transaction.
-- ============================================================================

BEGIN;

-- ────────────────────────────────────────────────────────────────────────────
-- 0. Pre-flight
-- ────────────────────────────────────────────────────────────────────────────
DO $$
BEGIN
  IF to_regprocedure('public.is_admin()') IS NULL THEN
    RAISE EXCEPTION 'public.is_admin() is missing — this is not the KROV schema.';
  END IF;
  IF to_regclass('public.levels') IS NULL THEN
    RAISE EXCEPTION 'public.levels is missing — apply 20261005000100_level_coupons.sql first.';
  END IF;
END $$;


-- ────────────────────────────────────────────────────────────────────────────
-- 1. giveaways
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.giveaways (
  id                     UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  slug                   TEXT        NOT NULL,
  title                  TEXT        NOT NULL,
  short_description      TEXT        NOT NULL DEFAULT '',
  description            TEXT        NOT NULL DEFAULT '',
  cover_image_url        TEXT,
  card_image_url         TEXT,
  prize_title            TEXT        NOT NULL,
  prize_description      TEXT        NOT NULL DEFAULT '',
  -- Informational only ("valorado en hasta ₡50 000"); never used in any rule.
  prize_value_crc        INTEGER,
  terms                  TEXT        NOT NULL DEFAULT '',
  starts_at              TIMESTAMPTZ NOT NULL,
  ends_at                TIMESTAMPTZ NOT NULL,
  status                 TEXT        NOT NULL DEFAULT 'draft',
  published_at           TIMESTAMPTZ,
  cancelled_at           TIMESTAMPTZ,
  cancelled_by           UUID        REFERENCES public.profiles(id) ON DELETE SET NULL,
  cancel_reason          TEXT,
  audience               TEXT        NOT NULL DEFAULT 'public',
  -- KROV identities must have confirmed their e-mail to qualify.
  require_verified_email BOOLEAN     NOT NULL DEFAULT true,
  display_order          INTEGER     NOT NULL DEFAULT 0,
  config_version         INTEGER     NOT NULL DEFAULT 1,
  created_by             UUID        REFERENCES public.profiles(id) ON DELETE SET NULL,
  updated_by             UUID        REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT giveaways_status_valid    CHECK (status IN ('draft', 'published', 'cancelled', 'drawn')),
  CONSTRAINT giveaways_audience_valid  CHECK (audience IN ('public', 'registered', 'ranks')),
  CONSTRAINT giveaways_slug_format     CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(slug) BETWEEN 3 AND 80),
  CONSTRAINT giveaways_title_len       CHECK (char_length(btrim(title)) BETWEEN 3 AND 120),
  CONSTRAINT giveaways_short_len       CHECK (char_length(short_description) <= 280),
  CONSTRAINT giveaways_description_len CHECK (char_length(description) <= 10000),
  CONSTRAINT giveaways_prize_title_len CHECK (char_length(btrim(prize_title)) BETWEEN 2 AND 120),
  CONSTRAINT giveaways_prize_desc_len  CHECK (char_length(prize_description) <= 2000),
  CONSTRAINT giveaways_prize_value     CHECK (prize_value_crc IS NULL OR prize_value_crc BETWEEN 1 AND 100000000),
  CONSTRAINT giveaways_terms_len       CHECK (char_length(terms) <= 20000),
  CONSTRAINT giveaways_dates           CHECK (ends_at > starts_at),
  CONSTRAINT giveaways_display_order   CHECK (display_order BETWEEN -1000 AND 1000),
  CONSTRAINT giveaways_published_at    CHECK (status <> 'published' OR published_at IS NOT NULL),
  CONSTRAINT giveaways_cancel_reason   CHECK (status <> 'cancelled' OR cancel_reason IS NOT NULL),
  CONSTRAINT giveaways_config_version  CHECK (config_version >= 1)
);

CREATE UNIQUE INDEX IF NOT EXISTS giveaways_slug_key ON public.giveaways (slug);
-- Public listing / carousel: visible rows by priority.
CREATE INDEX IF NOT EXISTS giveaways_public_idx
  ON public.giveaways (display_order, ends_at)
  WHERE status <> 'draft' AND published_at IS NOT NULL;


-- ────────────────────────────────────────────────────────────────────────────
-- 2. Configuration child tables
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.giveaway_eligible_levels (
  giveaway_id  UUID    NOT NULL REFERENCES public.giveaways(id) ON DELETE CASCADE,
  level_number INTEGER NOT NULL REFERENCES public.levels(level_number) ON UPDATE CASCADE ON DELETE RESTRICT,
  PRIMARY KEY (giveaway_id, level_number)
);

CREATE TABLE IF NOT EXISTS public.giveaway_source_configs (
  giveaway_id  UUID    NOT NULL REFERENCES public.giveaways(id) ON DELETE CASCADE,
  source       TEXT    NOT NULL CHECK (source IN ('krov', 'instagram', 'tiktok')),
  enabled      BOOLEAN NOT NULL DEFAULT false,
  base_entries INTEGER NOT NULL DEFAULT 1 CHECK (base_entries BETWEEN 1 AND 1000),
  PRIMARY KEY (giveaway_id, source)
);

CREATE TABLE IF NOT EXISTS public.giveaway_purchase_rules (
  giveaway_id            UUID    PRIMARY KEY REFERENCES public.giveaways(id) ON DELETE CASCADE,
  enabled                BOOLEAN NOT NULL DEFAULT false,
  -- order_count  = eligible orders
  -- order_amount = SUM(subtotal - discount) of eligible orders, whole colones
  --                (shipping excluded — the same base XP uses)
  -- order_xp     = SUM(profile_experience_events.xp_earned) of eligible orders
  metric                 TEXT    NOT NULL DEFAULT 'order_count'
                         CHECK (metric IN ('order_count', 'order_amount', 'order_xp')),
  -- all_time = every order before ends_at; campaign = [starts_at, ends_at);
  -- custom   = [period_from, LEAST(period_to, ends_at))
  period                 TEXT    NOT NULL DEFAULT 'campaign'
                         CHECK (period IN ('all_time', 'campaign', 'custom')),
  period_from            TIMESTAMPTZ,
  period_to              TIMESTAMPTZ,
  -- Canonical completed states only: pending = unpaid / unconfirmed, denied =
  -- cancelled / rejected / payment failed. Refunded or failed payments never
  -- count, whatever the order status (enforced by the engine).
  eligible_statuses      public.order_status[] NOT NULL DEFAULT ARRAY['received', 'shipped']::public.order_status[],
  count_wholesale_orders BOOLEAN NOT NULL DEFAULT true,
  max_entries            INTEGER CHECK (max_entries IS NULL OR max_entries BETWEEN 1 AND 100000),

  CONSTRAINT giveaway_purchase_rules_statuses CHECK (
    cardinality(eligible_statuses) BETWEEN 1 AND 2
    AND eligible_statuses <@ ARRAY['received', 'shipped']::public.order_status[]
  ),
  CONSTRAINT giveaway_purchase_rules_period CHECK (
    period <> 'custom' OR (period_from IS NOT NULL AND period_to IS NOT NULL AND period_to > period_from)
  )
);

CREATE TABLE IF NOT EXISTS public.giveaway_purchase_tiers (
  id          UUID    PRIMARY KEY DEFAULT gen_random_uuid(),
  giveaway_id UUID    NOT NULL REFERENCES public.giveaways(id) ON DELETE CASCADE,
  -- A tier applies from min_value up to (next tier's min_value - 1); the
  -- highest tier is open-ended. No max column = no gaps, no overlaps.
  min_value   BIGINT  NOT NULL CHECK (min_value BETWEEN 1 AND 1000000000),
  entries     INTEGER NOT NULL CHECK (entries BETWEEN 1 AND 100000),
  UNIQUE (giveaway_id, min_value)
);

CREATE TABLE IF NOT EXISTS public.giveaway_steps (
  id                UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  giveaway_id       UUID        NOT NULL REFERENCES public.giveaways(id) ON DELETE CASCADE,
  position          INTEGER     NOT NULL CHECK (position BETWEEN 0 AND 99),
  title             TEXT        NOT NULL CHECK (char_length(btrim(title)) BETWEEN 2 AND 120),
  description       TEXT        NOT NULL DEFAULT '' CHECK (char_length(description) <= 1000),
  image_url         TEXT,
  is_required       BOOLEAN     NOT NULL DEFAULT false,
  -- none               informational: shown, never verified, awards nothing
  -- krov_account       satisfied by the KROV source
  -- instagram_follower satisfied by the active imported Instagram snapshot
  -- tiktok_follower    satisfied by the active imported TikTok snapshot
  -- purchase_history   satisfied by the purchase-bonus rule
  -- A step's participation value is NOT stored: it is read from the source /
  -- purchase rule it is linked to, so the page and the engine cannot disagree.
  validation_method TEXT        NOT NULL DEFAULT 'none'
                    CHECK (validation_method IN ('none', 'krov_account', 'instagram_follower',
                                                 'tiktok_follower', 'purchase_history')),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (giveaway_id, position)
);

CREATE TABLE IF NOT EXISTS public.giveaway_audit_log (
  id          BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  giveaway_id UUID        REFERENCES public.giveaways(id) ON DELETE SET NULL,
  -- SET NULL: removing an admin account must not erase the trail.
  actor_id    UUID        REFERENCES public.profiles(id) ON DELETE SET NULL,
  action      TEXT        NOT NULL,
  details     JSONB       NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS giveaway_audit_log_giveaway_idx
  ON public.giveaway_audit_log (giveaway_id, created_at DESC);


-- ────────────────────────────────────────────────────────────────────────────
-- 3. RLS + grants: admins read; nobody writes directly (RPCs only)
-- ────────────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['giveaways', 'giveaway_eligible_levels', 'giveaway_source_configs',
                           'giveaway_purchase_rules', 'giveaway_purchase_tiers', 'giveaway_steps',
                           'giveaway_audit_log']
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
-- 4. Storage: giveaway-images (public URLs, admin-only writes)
-- ────────────────────────────────────────────────────────────────────────────
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('giveaway-images', 'giveaway-images', true, 3145728,
        ARRAY['image/webp', 'image/jpeg', 'image/png', 'image/avif'])
ON CONFLICT (id) DO UPDATE
  SET public             = EXCLUDED.public,
      file_size_limit    = EXCLUDED.file_size_limit,
      allowed_mime_types = EXCLUDED.allowed_mime_types;

DROP POLICY IF EXISTS "Giveaway images: admins upload" ON storage.objects;
CREATE POLICY "Giveaway images: admins upload"
  ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'giveaway-images'
    AND public.is_admin()
    AND (storage.foldername(name))[1] = 'giveaways'
  );

DROP POLICY IF EXISTS "Giveaway images: admins list" ON storage.objects;
CREATE POLICY "Giveaway images: admins list"
  ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id = 'giveaway-images' AND public.is_admin());

DROP POLICY IF EXISTS "Giveaway images: admins update" ON storage.objects;
CREATE POLICY "Giveaway images: admins update"
  ON storage.objects FOR UPDATE TO authenticated
  USING (bucket_id = 'giveaway-images' AND public.is_admin())
  WITH CHECK (bucket_id = 'giveaway-images' AND public.is_admin());

DROP POLICY IF EXISTS "Giveaway images: admins delete" ON storage.objects;
CREATE POLICY "Giveaway images: admins delete"
  ON storage.objects FOR DELETE TO authenticated
  USING (bucket_id = 'giveaway-images' AND public.is_admin());


-- ────────────────────────────────────────────────────────────────────────────
-- 5. Derived lifecycle (pure)
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.giveaway_effective_status(
  p_status    TEXT,
  p_starts_at TIMESTAMPTZ,
  p_ends_at   TIMESTAMPTZ,
  p_now       TIMESTAMPTZ
) RETURNS TEXT
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = public, pg_temp
AS $$
  SELECT CASE
    WHEN p_status IN ('draft', 'cancelled', 'drawn') THEN p_status
    WHEN p_now < p_starts_at THEN 'scheduled'
    WHEN p_now < p_ends_at   THEN 'active'
    ELSE 'ended'
  END;
$$;

CREATE OR REPLACE FUNCTION public.giveaway_is_public(
  p_status       TEXT,
  p_published_at TIMESTAMPTZ,
  p_now          TIMESTAMPTZ
) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = public, pg_temp
AS $$
  SELECT p_status <> 'draft' AND p_published_at IS NOT NULL AND p_published_at <= p_now;
$$;

REVOKE ALL ON FUNCTION public.giveaway_effective_status(TEXT, TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.giveaway_is_public(TEXT, TIMESTAMPTZ, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.giveaway_effective_status(TEXT, TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ) TO service_role;
GRANT EXECUTE ON FUNCTION public.giveaway_is_public(TEXT, TIMESTAMPTZ, TIMESTAMPTZ) TO service_role;


-- ────────────────────────────────────────────────────────────────────────────
-- 6. The configuration the participation engine reads (fingerprint source)
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.giveaway_engine_config(p_giveaway_id UUID)
RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = public, pg_temp
AS $$
  SELECT jsonb_build_object(
    'starts_at', g.starts_at,
    'ends_at', g.ends_at,
    'audience', g.audience,
    'require_verified_email', g.require_verified_email,
    'eligible_levels', COALESCE((
      SELECT jsonb_agg(l.level_number ORDER BY l.level_number)
        FROM public.giveaway_eligible_levels l WHERE l.giveaway_id = g.id), '[]'::jsonb),
    'sources', COALESCE((
      SELECT jsonb_object_agg(s.source, jsonb_build_object('enabled', s.enabled, 'base_entries', s.base_entries))
        FROM public.giveaway_source_configs s WHERE s.giveaway_id = g.id), '{}'::jsonb),
    'purchase', (
      SELECT jsonb_build_object(
        'enabled', r.enabled, 'metric', r.metric, 'period', r.period,
        'period_from', r.period_from, 'period_to', r.period_to,
        'eligible_statuses', to_jsonb(r.eligible_statuses),
        'count_wholesale_orders', r.count_wholesale_orders, 'max_entries', r.max_entries,
        'tiers', COALESCE((
          SELECT jsonb_agg(jsonb_build_object('min_value', t.min_value, 'entries', t.entries) ORDER BY t.min_value)
            FROM public.giveaway_purchase_tiers t WHERE t.giveaway_id = g.id), '[]'::jsonb))
        FROM public.giveaway_purchase_rules r WHERE r.giveaway_id = g.id)
  )
  FROM public.giveaways g
  WHERE g.id = p_giveaway_id;
$$;

REVOKE ALL ON FUNCTION public.giveaway_engine_config(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.giveaway_engine_config(UUID) TO service_role;


-- ────────────────────────────────────────────────────────────────────────────
-- 7. Validation helpers (internal)
-- ────────────────────────────────────────────────────────────────────────────
-- An image must be an https public URL of THIS bucket (no hotlinking, no
-- javascript:/data: URLs reaching an <img> or a CSS background).
CREATE OR REPLACE FUNCTION public.giveaway_valid_image_url(p_url TEXT)
RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT p_url IS NULL OR (
    char_length(p_url) <= 1000
    AND p_url ~ '^https://[A-Za-z0-9.-]+(:[0-9]+)?/storage/v1/object/public/giveaway-images/giveaways/[A-Za-z0-9._/-]+$'
  );
$$;

REVOKE ALL ON FUNCTION public.giveaway_valid_image_url(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.giveaway_valid_image_url(TEXT) TO service_role;

ALTER TABLE public.giveaways DROP CONSTRAINT IF EXISTS giveaways_images_valid;
ALTER TABLE public.giveaways ADD CONSTRAINT giveaways_images_valid
  CHECK (public.giveaway_valid_image_url(cover_image_url) AND public.giveaway_valid_image_url(card_image_url));
ALTER TABLE public.giveaway_steps DROP CONSTRAINT IF EXISTS giveaway_steps_image_valid;
ALTER TABLE public.giveaway_steps ADD CONSTRAINT giveaway_steps_image_valid
  CHECK (public.giveaway_valid_image_url(image_url));


-- ────────────────────────────────────────────────────────────────────────────
-- 8. admin_save_giveaway — atomic create / edit of the whole configuration
-- ────────────────────────────────────────────────────────────────────────────
-- p_giveaway_id NULL = create. p_expected_updated_at = the updated_at the form
-- was loaded with (optimistic lock; required for edits).
--
-- Payload (every key required; the server action builds it from a zod-checked
-- form — lib/giveaways/schema.ts mirrors these limits):
--   { title, slug, short_description, description, cover_image_url,
--     card_image_url, prize_title, prize_description, prize_value_crc, terms,
--     starts_at, ends_at, audience, eligible_levels: int[],
--     require_verified_email, display_order,
--     sources: { krov|instagram|tiktok: { enabled, base_entries } },
--     purchase: { enabled, metric, period, period_from, period_to,
--                 eligible_statuses: text[], count_wholesale_orders,
--                 max_entries, tiers: [{ min_value, entries }] },
--     steps: [{ title, description, image_url, is_required, validation_method }] }
CREATE OR REPLACE FUNCTION public.admin_save_giveaway(
  p_giveaway_id         UUID,
  p_payload             JSONB,
  p_expected_updated_at TIMESTAMPTZ
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor      UUID := auth.uid();
  v_existing   public.giveaways%ROWTYPE;
  v_id         UUID;
  v_before     JSONB;
  v_after      JSONB;
  v_engine_before JSONB;
  v_engine_after  JSONB;
  v_sources    JSONB;
  v_purchase   JSONB;
  v_steps      JSONB;
  v_tiers      JSONB;
  v_levels     JSONB;
  v_src        TEXT;
  v_enabled    BOOLEAN;
  v_entries    NUMERIC;
  v_any_source BOOLEAN := false;
  v_krov_on    BOOLEAN;
  v_ig_on      BOOLEAN;
  v_tt_on      BOOLEAN;
  v_audience   TEXT;
  v_starts     TIMESTAMPTZ;
  v_ends       TIMESTAMPTZ;
  v_prev_min   BIGINT := 0;
  v_tier       JSONB;
  v_step       JSONB;
  v_pos        INTEGER := 0;
  v_method     TEXT;
  v_level      JSONB;
  v_status_arr public.order_status[];
  v_purchase_on BOOLEAN;
  v_text       TEXT;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'giveaway_forbidden';
  END IF;
  IF p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION 'giveaway_invalid_payload';
  END IF;

  v_sources  := p_payload -> 'sources';
  v_purchase := p_payload -> 'purchase';
  v_steps    := COALESCE(p_payload -> 'steps', '[]'::jsonb);
  v_levels   := COALESCE(p_payload -> 'eligible_levels', '[]'::jsonb);
  v_tiers    := COALESCE(v_purchase -> 'tiers', '[]'::jsonb);

  IF jsonb_typeof(v_sources) IS DISTINCT FROM 'object'
     OR jsonb_typeof(v_purchase) IS DISTINCT FROM 'object'
     OR jsonb_typeof(v_steps) <> 'array'
     OR jsonb_typeof(v_levels) <> 'array'
     OR jsonb_typeof(v_tiers) <> 'array' THEN
    RAISE EXCEPTION 'giveaway_invalid_payload';
  END IF;

  -- ── Dates ─────────────────────────────────────────────────────────────────
  BEGIN
    v_starts := (p_payload ->> 'starts_at')::timestamptz;
    v_ends   := (p_payload ->> 'ends_at')::timestamptz;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'giveaway_invalid_dates';
  END;
  IF v_starts IS NULL OR v_ends IS NULL OR v_ends <= v_starts THEN
    RAISE EXCEPTION 'giveaway_invalid_dates';
  END IF;

  -- ── Audience + sources ────────────────────────────────────────────────────
  v_audience := p_payload ->> 'audience';
  IF v_audience IS NULL OR v_audience NOT IN ('public', 'registered', 'ranks') THEN
    RAISE EXCEPTION 'giveaway_invalid_audience';
  END IF;

  FOREACH v_src IN ARRAY ARRAY['krov', 'instagram', 'tiktok'] LOOP
    IF jsonb_typeof(v_sources -> v_src) IS DISTINCT FROM 'object'
       OR jsonb_typeof(v_sources -> v_src -> 'enabled') IS DISTINCT FROM 'boolean'
       OR jsonb_typeof(v_sources -> v_src -> 'base_entries') IS DISTINCT FROM 'number' THEN
      RAISE EXCEPTION 'giveaway_invalid_sources';
    END IF;
    v_entries := (v_sources -> v_src ->> 'base_entries')::numeric;
    IF v_entries IS NULL OR v_entries <> trunc(v_entries) OR v_entries NOT BETWEEN 1 AND 1000 THEN
      RAISE EXCEPTION 'giveaway_invalid_entries:%', v_src;
    END IF;
    v_any_source := v_any_source OR (v_sources -> v_src ->> 'enabled')::boolean;
  END LOOP;
  IF NOT v_any_source THEN
    RAISE EXCEPTION 'giveaway_no_sources';
  END IF;
  v_krov_on := (v_sources -> 'krov' ->> 'enabled')::boolean;
  v_ig_on   := (v_sources -> 'instagram' ->> 'enabled')::boolean;
  v_tt_on   := (v_sources -> 'tiktok' ->> 'enabled')::boolean;

  -- Social identities are never linked to KROV accounts, so they can never be
  -- "registered" or have a rank.
  IF v_audience IN ('registered', 'ranks') AND (v_ig_on OR v_tt_on OR NOT v_krov_on) THEN
    RAISE EXCEPTION 'giveaway_audience_source_conflict';
  END IF;

  IF v_audience = 'ranks' THEN
    IF jsonb_array_length(v_levels) = 0 THEN
      RAISE EXCEPTION 'giveaway_ranks_required';
    END IF;
    FOR v_level IN SELECT * FROM jsonb_array_elements(v_levels) LOOP
      IF jsonb_typeof(v_level) <> 'number'
         OR NOT EXISTS (SELECT 1 FROM public.levels WHERE level_number = (v_level #>> '{}')::numeric) THEN
        RAISE EXCEPTION 'giveaway_invalid_rank';
      END IF;
    END LOOP;
  ELSIF jsonb_array_length(v_levels) > 0 THEN
    RAISE EXCEPTION 'giveaway_ranks_not_applicable';
  END IF;

  -- ── Purchase rule ─────────────────────────────────────────────────────────
  IF jsonb_typeof(v_purchase -> 'enabled') IS DISTINCT FROM 'boolean'
     OR (v_purchase ->> 'metric') NOT IN ('order_count', 'order_amount', 'order_xp')
     OR (v_purchase ->> 'period') NOT IN ('all_time', 'campaign', 'custom')
     OR jsonb_typeof(v_purchase -> 'eligible_statuses') IS DISTINCT FROM 'array'
     OR jsonb_typeof(v_purchase -> 'count_wholesale_orders') IS DISTINCT FROM 'boolean' THEN
    RAISE EXCEPTION 'giveaway_invalid_purchase_rule';
  END IF;
  v_purchase_on := (v_purchase ->> 'enabled')::boolean;

  BEGIN
    SELECT array_agg(DISTINCT s::public.order_status) INTO v_status_arr
      FROM jsonb_array_elements_text(v_purchase -> 'eligible_statuses') s;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'giveaway_invalid_order_statuses';
  END;
  IF v_status_arr IS NULL OR NOT (v_status_arr <@ ARRAY['received', 'shipped']::public.order_status[]) THEN
    RAISE EXCEPTION 'giveaway_invalid_order_statuses';
  END IF;

  IF (v_purchase ->> 'period') = 'custom' THEN
    BEGIN
      IF (v_purchase ->> 'period_from')::timestamptz IS NULL
         OR (v_purchase ->> 'period_to')::timestamptz IS NULL
         OR (v_purchase ->> 'period_to')::timestamptz <= (v_purchase ->> 'period_from')::timestamptz THEN
        RAISE EXCEPTION 'giveaway_invalid_purchase_period';
      END IF;
    EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN
      RAISE EXCEPTION 'giveaway_invalid_purchase_period';
    END;
  END IF;

  IF (v_purchase -> 'max_entries') IS NOT NULL AND jsonb_typeof(v_purchase -> 'max_entries') <> 'null' THEN
    IF jsonb_typeof(v_purchase -> 'max_entries') <> 'number'
       OR (v_purchase ->> 'max_entries')::numeric <> trunc((v_purchase ->> 'max_entries')::numeric)
       OR (v_purchase ->> 'max_entries')::numeric NOT BETWEEN 1 AND 100000 THEN
      RAISE EXCEPTION 'giveaway_invalid_purchase_rule';
    END IF;
  END IF;

  IF jsonb_array_length(v_tiers) > 20 THEN
    RAISE EXCEPTION 'giveaway_invalid_tiers';
  END IF;
  FOR v_tier IN SELECT * FROM jsonb_array_elements(v_tiers) LOOP
    IF jsonb_typeof(v_tier -> 'min_value') <> 'number' OR jsonb_typeof(v_tier -> 'entries') <> 'number'
       OR (v_tier ->> 'min_value')::numeric <> trunc((v_tier ->> 'min_value')::numeric)
       OR (v_tier ->> 'entries')::numeric <> trunc((v_tier ->> 'entries')::numeric)
       OR (v_tier ->> 'min_value')::numeric NOT BETWEEN 1 AND 1000000000
       OR (v_tier ->> 'entries')::numeric NOT BETWEEN 1 AND 100000
       OR (v_tier ->> 'min_value')::numeric <= v_prev_min THEN
      RAISE EXCEPTION 'giveaway_invalid_tiers';
    END IF;
    v_prev_min := (v_tier ->> 'min_value')::bigint;
  END LOOP;

  IF v_purchase_on THEN
    IF NOT v_krov_on THEN
      -- Purchase history belongs to KROV accounts only.
      RAISE EXCEPTION 'giveaway_purchase_requires_krov';
    END IF;
    IF jsonb_array_length(v_tiers) = 0 THEN
      RAISE EXCEPTION 'giveaway_invalid_tiers';
    END IF;
  END IF;

  -- ── Steps ─────────────────────────────────────────────────────────────────
  IF jsonb_array_length(v_steps) > 20 THEN
    RAISE EXCEPTION 'giveaway_invalid_steps';
  END IF;
  FOR v_step IN SELECT * FROM jsonb_array_elements(v_steps) LOOP
    v_method := COALESCE(v_step ->> 'validation_method', 'none');
    IF jsonb_typeof(v_step) <> 'object'
       OR jsonb_typeof(v_step -> 'is_required') IS DISTINCT FROM 'boolean'
       OR v_method NOT IN ('none', 'krov_account', 'instagram_follower', 'tiktok_follower', 'purchase_history') THEN
      RAISE EXCEPTION 'giveaway_invalid_steps';
    END IF;
    IF (v_method = 'krov_account' AND NOT v_krov_on)
       OR (v_method = 'instagram_follower' AND NOT v_ig_on)
       OR (v_method = 'tiktok_follower' AND NOT v_tt_on)
       OR (v_method = 'purchase_history' AND NOT v_purchase_on) THEN
      RAISE EXCEPTION 'giveaway_step_source_disabled:%', v_pos + 1;
    END IF;
    v_pos := v_pos + 1;
  END LOOP;

  -- ── Text fields (lengths are also CHECK constraints; codes are friendlier) ─
  v_text := btrim(COALESCE(p_payload ->> 'title', ''));
  IF char_length(v_text) NOT BETWEEN 3 AND 120 THEN RAISE EXCEPTION 'giveaway_invalid_title'; END IF;
  v_text := COALESCE(p_payload ->> 'slug', '');
  IF NOT (v_text ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(v_text) BETWEEN 3 AND 80) THEN
    RAISE EXCEPTION 'giveaway_invalid_slug';
  END IF;
  IF EXISTS (SELECT 1 FROM public.giveaways
              WHERE slug = v_text AND id IS DISTINCT FROM p_giveaway_id) THEN
    RAISE EXCEPTION 'giveaway_slug_taken';
  END IF;
  v_text := btrim(COALESCE(p_payload ->> 'prize_title', ''));
  IF char_length(v_text) NOT BETWEEN 2 AND 120 THEN RAISE EXCEPTION 'giveaway_invalid_prize'; END IF;
  IF NOT public.giveaway_valid_image_url(p_payload ->> 'cover_image_url')
     OR NOT public.giveaway_valid_image_url(p_payload ->> 'card_image_url') THEN
    RAISE EXCEPTION 'giveaway_invalid_image';
  END IF;

  -- ── Existing row (edit) ───────────────────────────────────────────────────
  IF p_giveaway_id IS NOT NULL THEN
    SELECT * INTO v_existing FROM public.giveaways WHERE id = p_giveaway_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'giveaway_not_found';
    END IF;
    IF p_expected_updated_at IS NULL OR v_existing.updated_at <> p_expected_updated_at THEN
      RAISE EXCEPTION 'giveaway_stale';
    END IF;
    IF v_existing.status = 'cancelled' THEN
      RAISE EXCEPTION 'giveaway_locked';
    END IF;
    v_before        := to_jsonb(v_existing);
    v_engine_before := public.giveaway_engine_config(p_giveaway_id);
    v_id            := p_giveaway_id;
  END IF;

  BEGIN
    IF v_id IS NULL THEN
      INSERT INTO public.giveaways (
        slug, title, short_description, description, cover_image_url, card_image_url,
        prize_title, prize_description, prize_value_crc, terms, starts_at, ends_at,
        audience, require_verified_email, display_order, created_by, updated_by
      ) VALUES (
        p_payload ->> 'slug', btrim(p_payload ->> 'title'),
        COALESCE(p_payload ->> 'short_description', ''), COALESCE(p_payload ->> 'description', ''),
        NULLIF(p_payload ->> 'cover_image_url', ''), NULLIF(p_payload ->> 'card_image_url', ''),
        btrim(p_payload ->> 'prize_title'), COALESCE(p_payload ->> 'prize_description', ''),
        (p_payload ->> 'prize_value_crc')::integer, COALESCE(p_payload ->> 'terms', ''),
        v_starts, v_ends, v_audience,
        COALESCE((p_payload ->> 'require_verified_email')::boolean, true),
        COALESCE((p_payload ->> 'display_order')::integer, 0), v_actor, v_actor
      ) RETURNING id INTO v_id;
    ELSE
      UPDATE public.giveaways SET
        slug = p_payload ->> 'slug',
        title = btrim(p_payload ->> 'title'),
        short_description = COALESCE(p_payload ->> 'short_description', ''),
        description = COALESCE(p_payload ->> 'description', ''),
        cover_image_url = NULLIF(p_payload ->> 'cover_image_url', ''),
        card_image_url = NULLIF(p_payload ->> 'card_image_url', ''),
        prize_title = btrim(p_payload ->> 'prize_title'),
        prize_description = COALESCE(p_payload ->> 'prize_description', ''),
        prize_value_crc = (p_payload ->> 'prize_value_crc')::integer,
        terms = COALESCE(p_payload ->> 'terms', ''),
        starts_at = v_starts,
        ends_at = v_ends,
        audience = v_audience,
        require_verified_email = COALESCE((p_payload ->> 'require_verified_email')::boolean, true),
        display_order = COALESCE((p_payload ->> 'display_order')::integer, 0),
        updated_by = v_actor,
        updated_at = clock_timestamp()
      WHERE id = v_id;
    END IF;
  EXCEPTION
    WHEN unique_violation THEN
      RAISE EXCEPTION 'giveaway_slug_taken';
    WHEN check_violation OR invalid_text_representation OR numeric_value_out_of_range THEN
      RAISE EXCEPTION 'giveaway_invalid_payload';
  END;

  -- ── Children: replace as a whole (they belong to this configuration) ──────
  DELETE FROM public.giveaway_eligible_levels WHERE giveaway_id = v_id;
  INSERT INTO public.giveaway_eligible_levels (giveaway_id, level_number)
  SELECT DISTINCT v_id, (e #>> '{}')::integer FROM jsonb_array_elements(v_levels) e;

  FOREACH v_src IN ARRAY ARRAY['krov', 'instagram', 'tiktok'] LOOP
    INSERT INTO public.giveaway_source_configs (giveaway_id, source, enabled, base_entries)
    VALUES (v_id, v_src, (v_sources -> v_src ->> 'enabled')::boolean,
            (v_sources -> v_src ->> 'base_entries')::integer)
    ON CONFLICT (giveaway_id, source) DO UPDATE
      SET enabled = EXCLUDED.enabled, base_entries = EXCLUDED.base_entries;
  END LOOP;

  INSERT INTO public.giveaway_purchase_rules (
    giveaway_id, enabled, metric, period, period_from, period_to,
    eligible_statuses, count_wholesale_orders, max_entries
  ) VALUES (
    v_id, v_purchase_on, v_purchase ->> 'metric', v_purchase ->> 'period',
    CASE WHEN v_purchase ->> 'period' = 'custom' THEN (v_purchase ->> 'period_from')::timestamptz END,
    CASE WHEN v_purchase ->> 'period' = 'custom' THEN (v_purchase ->> 'period_to')::timestamptz END,
    v_status_arr, (v_purchase ->> 'count_wholesale_orders')::boolean,
    (v_purchase ->> 'max_entries')::integer
  )
  ON CONFLICT (giveaway_id) DO UPDATE SET
    enabled = EXCLUDED.enabled, metric = EXCLUDED.metric, period = EXCLUDED.period,
    period_from = EXCLUDED.period_from, period_to = EXCLUDED.period_to,
    eligible_statuses = EXCLUDED.eligible_statuses,
    count_wholesale_orders = EXCLUDED.count_wholesale_orders,
    max_entries = EXCLUDED.max_entries;

  DELETE FROM public.giveaway_purchase_tiers WHERE giveaway_id = v_id;
  INSERT INTO public.giveaway_purchase_tiers (giveaway_id, min_value, entries)
  SELECT v_id, (t ->> 'min_value')::bigint, (t ->> 'entries')::integer
    FROM jsonb_array_elements(v_tiers) t;

  DELETE FROM public.giveaway_steps WHERE giveaway_id = v_id;
  BEGIN
    INSERT INTO public.giveaway_steps (giveaway_id, position, title, description, image_url, is_required, validation_method)
    SELECT v_id, (s.ord - 1)::integer, btrim(s.step ->> 'title'), COALESCE(s.step ->> 'description', ''),
           NULLIF(s.step ->> 'image_url', ''), (s.step ->> 'is_required')::boolean,
           COALESCE(s.step ->> 'validation_method', 'none')
      FROM jsonb_array_elements(v_steps) WITH ORDINALITY AS s(step, ord);
  EXCEPTION WHEN check_violation OR not_null_violation THEN
    RAISE EXCEPTION 'giveaway_invalid_steps';
  END;

  -- ── Engine fingerprint → config_version; drawn = engine frozen ───────────
  v_engine_after := public.giveaway_engine_config(v_id);
  IF p_giveaway_id IS NOT NULL AND v_engine_before IS DISTINCT FROM v_engine_after THEN
    IF v_existing.status = 'drawn' THEN
      -- Presentation (texts, images, steps, order) stays editable after the
      -- draw; anything the result depended on does not.
      RAISE EXCEPTION 'giveaway_locked';
    END IF;
    UPDATE public.giveaways SET config_version = config_version + 1 WHERE id = v_id;
  END IF;

  SELECT to_jsonb(g) INTO v_after FROM public.giveaways g WHERE g.id = v_id;

  INSERT INTO public.giveaway_audit_log (giveaway_id, actor_id, action, details)
  VALUES (v_id, v_actor,
          CASE WHEN p_giveaway_id IS NULL THEN 'giveaway.create' ELSE 'giveaway.update' END,
          jsonb_build_object(
            'before', v_before, 'after', v_after,
            'engine_before', v_engine_before, 'engine_after', v_engine_after));

  RETURN jsonb_build_object(
    'id', v_id,
    'slug', v_after ->> 'slug',
    'updated_at', v_after ->> 'updated_at',
    'config_version', (v_after ->> 'config_version')::integer
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_save_giveaway(UUID, JSONB, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_save_giveaway(UUID, JSONB, TIMESTAMPTZ) TO authenticated, service_role;


-- ────────────────────────────────────────────────────────────────────────────
-- 9. admin_set_giveaway_status — publish / schedule / unpublish / cancel
-- ────────────────────────────────────────────────────────────────────────────
--   publish    draft -> published. p_publish_at NULL = visible now; a future
--              time = scheduled publication (must be before ends_at). Also
--              re-times a published giveaway that is not yet visible.
--   unpublish  published -> draft (hidden again). Not after a draw.
--   cancel     draft | published -> cancelled, p_reason required. Final.
-- 'drawn' is reachable only through the draw (part 3).
CREATE OR REPLACE FUNCTION public.admin_set_giveaway_status(
  p_giveaway_id UUID,
  p_action      TEXT,
  p_publish_at  TIMESTAMPTZ DEFAULT NULL,
  p_reason      TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor  UUID := auth.uid();
  v_g      public.giveaways%ROWTYPE;
  v_now    TIMESTAMPTZ := now();
  v_when   TIMESTAMPTZ;
  v_reason TEXT := NULLIF(btrim(COALESCE(p_reason, '')), '');
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'giveaway_forbidden';
  END IF;

  SELECT * INTO v_g FROM public.giveaways WHERE id = p_giveaway_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'giveaway_not_found';
  END IF;

  IF p_action = 'publish' THEN
    IF v_g.status = 'published' AND v_g.published_at <= v_now THEN
      RAISE EXCEPTION 'giveaway_already_published';
    END IF;
    IF v_g.status NOT IN ('draft', 'published') THEN
      RAISE EXCEPTION 'giveaway_invalid_transition';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.giveaway_source_configs
                    WHERE giveaway_id = v_g.id AND enabled) THEN
      RAISE EXCEPTION 'giveaway_no_sources';
    END IF;
    v_when := GREATEST(COALESCE(p_publish_at, v_now), v_now);
    IF v_when >= v_g.ends_at THEN
      RAISE EXCEPTION 'giveaway_publish_after_end';
    END IF;
    UPDATE public.giveaways
       SET status = 'published', published_at = v_when, updated_by = v_actor, updated_at = clock_timestamp()
     WHERE id = v_g.id;

  ELSIF p_action = 'unpublish' THEN
    IF v_g.status <> 'published' THEN
      RAISE EXCEPTION 'giveaway_invalid_transition';
    END IF;
    UPDATE public.giveaways
       SET status = 'draft', published_at = NULL, updated_by = v_actor, updated_at = clock_timestamp()
     WHERE id = v_g.id;

  ELSIF p_action = 'cancel' THEN
    IF v_g.status NOT IN ('draft', 'published') THEN
      RAISE EXCEPTION 'giveaway_invalid_transition';
    END IF;
    IF v_reason IS NULL OR char_length(v_reason) NOT BETWEEN 5 AND 500 THEN
      RAISE EXCEPTION 'giveaway_reason_required';
    END IF;
    UPDATE public.giveaways
       SET status = 'cancelled', cancelled_at = v_now, cancelled_by = v_actor,
           cancel_reason = v_reason, updated_by = v_actor, updated_at = clock_timestamp()
     WHERE id = v_g.id;

  ELSE
    RAISE EXCEPTION 'giveaway_invalid_transition';
  END IF;

  INSERT INTO public.giveaway_audit_log (giveaway_id, actor_id, action, details)
  VALUES (v_g.id, v_actor, 'giveaway.' || p_action,
          jsonb_build_object('from_status', v_g.status, 'publish_at', v_when, 'reason', v_reason));

  SELECT * INTO v_g FROM public.giveaways WHERE id = p_giveaway_id;
  RETURN jsonb_build_object(
    'id', v_g.id,
    'status', v_g.status,
    'published_at', v_g.published_at,
    'updated_at', v_g.updated_at,
    'effective_status', public.giveaway_effective_status(v_g.status, v_g.starts_at, v_g.ends_at, v_now)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_set_giveaway_status(UUID, TEXT, TIMESTAMPTZ, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_set_giveaway_status(UUID, TEXT, TIMESTAMPTZ, TEXT) TO authenticated, service_role;

COMMIT;


-- ============================================================================
-- VERIFICATION (run after the migration; read-only)
-- ============================================================================
-- 1. Seven tables, RLS on, one admin-read policy each:
--   SELECT c.relname, c.relrowsecurity, count(p.polname) AS policies
--     FROM pg_class c LEFT JOIN pg_policy p ON p.polrelid = c.oid
--    WHERE c.relnamespace = 'public'::regnamespace AND c.relname LIKE 'giveaway%'
--    GROUP BY 1, 2 ORDER BY 1;
--
-- 2. API roles cannot write directly (all false):
--   SELECT t, has_table_privilege('authenticated', 'public.' || t, 'INSERT') AS auth_insert,
--          has_table_privilege('anon', 'public.' || t, 'SELECT') AS anon_select
--     FROM unnest(ARRAY['giveaways','giveaway_steps','giveaway_source_configs',
--                       'giveaway_purchase_rules','giveaway_purchase_tiers',
--                       'giveaway_eligible_levels','giveaway_audit_log']) t;
--
-- 3. Only the two admin RPCs are callable by authenticated; nothing by anon:
--   SELECT p.proname, has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
--          has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth
--     FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
--      AND (p.proname LIKE 'giveaway%' OR p.proname LIKE 'admin_%giveaway%') ORDER BY 1;
--
-- 4. Bucket + its four policies:
--   SELECT id, public, file_size_limit FROM storage.buckets WHERE id = 'giveaway-images';
--   SELECT polname FROM pg_policy WHERE polname LIKE 'Giveaway images:%';
