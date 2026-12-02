-- ============================================================================
-- 20261130000100_supplier_inventory_core.sql
-- Supplier inventory integration, step 1 of 4: the supplier catalog schema.
-- ----------------------------------------------------------------------------
-- WHAT THIS ADDS (tables only, plus their RLS and grants; no RPCs)
--
--   suppliers               one row per supplier (Eclipse is seeded DISABLED,
--                           in shadow mode, purchasing off). Holds every
--                           operational setting the sync and the storefront
--                           read, so they can be tuned without a deploy.
--   supplier_products       the supplier's catalog, independent of KROV's.
--                           Holds the supplier's COST and reported quantity, so
--                           it is admin-only: no anon access, and authenticated
--                           users see rows only when is_admin().
--   supplier_product_links  an admin-CONFIRMED mapping supplier product -> KROV
--                           variant. Nothing is ever mapped automatically;
--                           suggestions are computed on the fly in the admin UI
--                           and never stored as links.
--   supplier_sync_runs      one row per synchronization attempt (the lease, the
--                           audit trail, and the health history).
--   supplier_sync_snapshots the normalized snapshot of a QUARANTINED run, kept
--                           for review. Applied snapshots are not stored: the
--                           catalog tables are the last known good state.
--   supplier_stock_changes  what each applied run changed (quantity, cost,
--                           added, missing, relisted).
--   supplier_sessions       the supplier portal session cookie, ENCRYPTED by
--                           the app (AES-256-GCM) before it is written. Service
--                           role only: no policy, no grant to anon/authenticated.
--   supplier_alerts         alert state per (supplier, alert type) so admin
--                           emails are deduplicated and throttled.
--
-- WHAT THIS DELIBERATELY DOES NOT TOUCH
--   * product_variants.stock / products.decant_stock_ml. Supplier quantity is
--     never KROV inventory and is never written into those columns.
--   * product_variants.supplier_available (the manual WhatsApp "Por encargo"
--     flag). It keeps working exactly as before.
--   * Orders, order items, place_order, restore_variant_stock: step 3
--     (20261130000300).
--
-- WRITES
--   No table here has an INSERT/UPDATE/DELETE policy. Every write goes through
--   the SECURITY DEFINER RPCs of steps 2 and 4, which validate their input.
--   This project does NOT auto-grant new tables to the API roles, so the grants
--   below are explicit (see 20261127000500 for the precedent).
--
-- Idempotent: CREATE ... IF NOT EXISTS, guarded constraints, DROP POLICY IF
-- EXISTS, ON CONFLICT DO NOTHING. Apply on TESTING first.
-- Depends on: public.product_variants, public.is_admin(), auth.users.
-- ============================================================================


-- ════════════════════════════════════════════════════════════════════════════
-- 0. Pre-flight
-- ════════════════════════════════════════════════════════════════════════════
DO $$
BEGIN
  IF to_regclass('public.product_variants') IS NULL THEN
    RAISE EXCEPTION 'public.product_variants is missing: wrong project?';
  END IF;
  IF to_regprocedure('public.is_admin()') IS NULL THEN
    RAISE EXCEPTION 'public.is_admin() is missing: wrong project?';
  END IF;
END $$;


-- ════════════════════════════════════════════════════════════════════════════
-- 1. suppliers
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.suppliers (
  id                           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code                         TEXT NOT NULL UNIQUE,
  name                         TEXT NOT NULL,

  -- Switches. Selling from supplier stock needs ALL of:
  --   is_enabled AND purchasing_enabled AND NOT shadow_mode
  -- and a fresh successful sync. Synchronization needs is_enabled AND
  -- sync_enabled. purchasing_enabled is the kill switch for selling.
  is_enabled                   BOOLEAN NOT NULL DEFAULT FALSE,
  sync_enabled                 BOOLEAN NOT NULL DEFAULT FALSE,
  shadow_mode                  BOOLEAN NOT NULL DEFAULT TRUE,
  purchasing_enabled           BOOLEAN NOT NULL DEFAULT FALSE,

  -- Cadence and freshness.
  sync_interval_minutes        INT NOT NULL DEFAULT 30,
  max_snapshot_age_minutes     INT NOT NULL DEFAULT 90,

  -- Sellable quantity: max(0, reported - active allocations - buffer), capped.
  -- Buffer 0: Eclipse mostly lists 1-unit bottles, and a buffer of 1 turned
  -- every one of them into "Agotado". Raise it only to trade sales for caution.
  safety_buffer_units          INT NOT NULL DEFAULT 0,
  max_units_per_product        INT NOT NULL DEFAULT 2,

  -- Snapshot validation thresholds (all configurable, none hard-coded to 517).
  min_catalog_rows             INT NOT NULL DEFAULT 400,
  max_catalog_drop_pct         NUMERIC(6,2) NOT NULL DEFAULT 10,
  max_catalog_growth_pct       NUMERIC(6,2) NOT NULL DEFAULT 50,
  max_mapped_zeroed_pct        NUMERIC(6,2) NOT NULL DEFAULT 40,
  max_zero_share_increase_pts  NUMERIC(6,2) NOT NULL DEFAULT 25,
  max_reported_qty             INT NOT NULL DEFAULT 1000,
  max_invalid_row_pct          NUMERIC(6,2) NOT NULL DEFAULT 1,

  -- Margin protection. NULL = rule off. When set, a supplier-backed unit is
  -- only sellable if charged price >= cost * (1 + min_margin_pct / 100), and a
  -- product whose cost is unknown is NOT sellable (fail closed).
  min_margin_pct               NUMERIC(6,2) NULL,

  -- Customer-facing delivery note for supplier-backed items. NULL = the
  -- storefront's generic wording, which promises no timeframe.
  delivery_note                TEXT NULL,

  -- Authentication safety.
  max_auth_failures            INT NOT NULL DEFAULT 2,

  -- Health state, written only by the sync RPCs.
  consecutive_failures         INT NOT NULL DEFAULT 0,
  auth_failure_count           INT NOT NULL DEFAULT 0,
  sync_paused_reason           TEXT NULL,
  sync_paused_at               TIMESTAMPTZ NULL,
  last_attempt_at              TIMESTAMPTZ NULL,
  last_manual_attempt_at       TIMESTAMPTZ NULL,
  last_success_at              TIMESTAMPTZ NULL,
  -- When the catalog of the last applied run was FETCHED (its run's
  -- started_at). Freshness and "fulfilled allocations already reflected by the
  -- supplier" are both measured from this, never from the apply time.
  last_success_fetched_at      TIMESTAMPTZ NULL,
  last_success_run_id          UUID NULL,
  last_success_row_count       INT NULL,
  last_run_status              TEXT NULL,
  last_error_code              TEXT NULL,

  created_at                   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                   TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_suppliers_settings') THEN
    ALTER TABLE public.suppliers ADD CONSTRAINT chk_suppliers_settings CHECK (
          code ~ '^[a-z0-9_]{2,32}$'
      AND char_length(name) BETWEEN 1 AND 120
      AND sync_interval_minutes       BETWEEN 15 AND 1440
      AND max_snapshot_age_minutes    BETWEEN 15 AND 2880
      AND safety_buffer_units         BETWEEN 0 AND 100
      AND max_units_per_product       BETWEEN 0 AND 50
      AND min_catalog_rows            BETWEEN 1 AND 100000
      AND max_catalog_drop_pct        BETWEEN 0 AND 100
      AND max_catalog_growth_pct      BETWEEN 0 AND 1000
      AND max_mapped_zeroed_pct       BETWEEN 0 AND 100
      AND max_zero_share_increase_pts BETWEEN 0 AND 100
      AND max_reported_qty            BETWEEN 1 AND 1000000
      AND max_invalid_row_pct         BETWEEN 0 AND 100
      AND (min_margin_pct IS NULL OR min_margin_pct BETWEEN -100 AND 1000)
      AND (delivery_note IS NULL OR char_length(delivery_note) BETWEEN 1 AND 240)
      AND max_auth_failures           BETWEEN 1 AND 10
      AND consecutive_failures >= 0
      AND auth_failure_count   >= 0
      AND (sync_paused_reason IS NULL OR sync_paused_reason IN ('auth_failed', 'blocked'))
    );
  END IF;
END $$;


-- ════════════════════════════════════════════════════════════════════════════
-- 2. supplier_products
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.supplier_products (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  supplier_id        UUID NOT NULL REFERENCES public.suppliers(id) ON DELETE RESTRICT,
  external_id        TEXT NOT NULL,
  name               TEXT NOT NULL,
  brand              TEXT NULL,
  presentation       TEXT NULL,            -- as the supplier writes it ("100ml")
  size_ml            NUMERIC(8,2) NULL,    -- parsed from presentation; NULL = unknown
  image_url          TEXT NULL,
  gender             TEXT NULL,
  release_year       INT NULL,
  category_group     TEXT NULL,
  cost_price         NUMERIC(12,2) NULL,   -- supplier's wholesale price (KROV's cost)
  reported_qty       INT NOT NULL DEFAULT 0,
  is_listed          BOOLEAN NOT NULL DEFAULT TRUE,  -- present in the last applied snapshot
  first_seen_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_run_id   UUID NULL,
  missing_runs       INT NOT NULL DEFAULT 0,
  last_changed_at    TIMESTAMPTZ NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_supplier_products_external UNIQUE (supplier_id, external_id)
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_supplier_products_values') THEN
    ALTER TABLE public.supplier_products ADD CONSTRAINT chk_supplier_products_values CHECK (
          char_length(external_id) BETWEEN 1 AND 64
      AND char_length(name) BETWEEN 1 AND 300
      AND (size_ml IS NULL OR size_ml > 0)
      AND (cost_price IS NULL OR cost_price >= 0)
      AND reported_qty >= 0
      AND missing_runs >= 0
    );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_supplier_products_supplier_listed
  ON public.supplier_products (supplier_id, is_listed);


-- ════════════════════════════════════════════════════════════════════════════
-- 3. supplier_product_links (confirmed mappings only)
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.supplier_product_links (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  supplier_id          UUID NOT NULL REFERENCES public.suppliers(id) ON DELETE RESTRICT,
  supplier_product_id  UUID NOT NULL REFERENCES public.supplier_products(id) ON DELETE CASCADE,
  variant_id           UUID NOT NULL REFERENCES public.product_variants(id) ON DELETE CASCADE,
  selling_enabled      BOOLEAN NOT NULL DEFAULT TRUE,
  max_units            INT NULL,           -- per-product cap; NULL = supplier's cap
  confirmed_by         UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  confirmed_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  removed_by           UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  removed_at           TIMESTAMPTZ NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_supplier_links_max_units') THEN
    ALTER TABLE public.supplier_product_links ADD CONSTRAINT chk_supplier_links_max_units
      CHECK (max_units IS NULL OR max_units BETWEEN 0 AND 50);
  END IF;
END $$;

-- One ACTIVE mapping per supplier product and one per KROV variant. Removed
-- links stay as history, so the uniqueness is partial.
CREATE UNIQUE INDEX IF NOT EXISTS uq_supplier_links_active_product
  ON public.supplier_product_links (supplier_product_id) WHERE removed_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_supplier_links_active_variant
  ON public.supplier_product_links (variant_id) WHERE removed_at IS NULL;

-- Guard: a link may only point at a bottle or a set (never a decant or a
-- combo: their inventory is KROV's own liquid), and its supplier_id must be
-- the supplier product's. Runs for every writer, not just the admin RPC.
CREATE OR REPLACE FUNCTION public.tg_supplier_links_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_type      public.product_type;
  v_supplier  UUID;
BEGIN
  IF NEW.removed_at IS NOT NULL THEN
    RETURN NEW;   -- removing a link is always allowed
  END IF;

  SELECT product_type INTO v_type FROM public.product_variants WHERE id = NEW.variant_id;
  IF v_type IS NULL THEN
    RAISE EXCEPTION 'supplier link: variant % does not exist', NEW.variant_id;
  END IF;
  IF v_type::text NOT IN ('full_size', 'set') THEN
    RAISE EXCEPTION 'supplier link: only bottles and sets can be supplier-backed (variant type %)', v_type;
  END IF;

  SELECT supplier_id INTO v_supplier FROM public.supplier_products WHERE id = NEW.supplier_product_id;
  IF v_supplier IS NULL THEN
    RAISE EXCEPTION 'supplier link: supplier product % does not exist', NEW.supplier_product_id;
  END IF;
  NEW.supplier_id := v_supplier;
  NEW.updated_at  := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_supplier_links_guard ON public.supplier_product_links;
CREATE TRIGGER trg_supplier_links_guard
  BEFORE INSERT OR UPDATE ON public.supplier_product_links
  FOR EACH ROW EXECUTE FUNCTION public.tg_supplier_links_guard();


-- ════════════════════════════════════════════════════════════════════════════
-- 4. supplier_sync_runs (+ the one-running-run lease)
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.supplier_sync_runs (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  supplier_id          UUID NOT NULL REFERENCES public.suppliers(id) ON DELETE CASCADE,
  trigger              TEXT NOT NULL,
  status               TEXT NOT NULL DEFAULT 'running',
  started_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at          TIMESTAMPTZ NULL,
  lease_expires_at     TIMESTAMPTZ NOT NULL,
  triggered_by         UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  http_status          INT NULL,
  error_code           TEXT NULL,
  error_message        TEXT NULL,          -- sanitized by the app; never credentials
  rows_found           INT NULL,
  rows_valid           INT NULL,
  rows_invalid         INT NULL,
  duplicate_ids        INT NULL,
  products_added       INT NULL,
  products_changed     INT NULL,
  products_missing     INT NULL,
  products_relisted    INT NULL,
  mapped_affected      INT NULL,
  warnings             JSONB NOT NULL DEFAULT '[]'::jsonb,
  quarantine_reasons   JSONB NOT NULL DEFAULT '[]'::jsonb,
  snapshot_sha256      TEXT NULL,
  parser_version       TEXT NULL,
  applied              BOOLEAN NOT NULL DEFAULT FALSE,
  duration_ms          INT NULL,
  summary              JSONB NOT NULL DEFAULT '{}'::jsonb
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_supplier_runs_values') THEN
    ALTER TABLE public.supplier_sync_runs ADD CONSTRAINT chk_supplier_runs_values CHECK (
          trigger IN ('cron', 'manual', 'dry_run')
      AND status  IN ('running', 'succeeded', 'failed', 'quarantined', 'blocked', 'dry_run')
      AND (error_message IS NULL OR char_length(error_message) <= 500)
      AND (applied = FALSE OR status = 'succeeded')
    );
  END IF;
END $$;

-- The lease: at most one run in 'running' per supplier. begin_supplier_sync
-- (step 2) expires abandoned leases before it tries to take a new one.
CREATE UNIQUE INDEX IF NOT EXISTS uq_supplier_runs_one_running
  ON public.supplier_sync_runs (supplier_id) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS idx_supplier_runs_recent
  ON public.supplier_sync_runs (supplier_id, started_at DESC);


-- ════════════════════════════════════════════════════════════════════════════
-- 5. supplier_sync_snapshots (quarantined snapshots, for review)
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.supplier_sync_snapshots (
  run_id      UUID PRIMARY KEY REFERENCES public.supplier_sync_runs(id) ON DELETE CASCADE,
  item_count  INT NOT NULL,
  items       JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);


-- ════════════════════════════════════════════════════════════════════════════
-- 6. supplier_stock_changes
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.supplier_stock_changes (
  id                   BIGSERIAL PRIMARY KEY,
  run_id               UUID NOT NULL REFERENCES public.supplier_sync_runs(id) ON DELETE CASCADE,
  supplier_product_id  UUID NOT NULL REFERENCES public.supplier_products(id) ON DELETE CASCADE,
  change_type          TEXT NOT NULL,
  old_qty              INT NULL,
  new_qty              INT NULL,
  old_cost             NUMERIC(12,2) NULL,
  new_cost             NUMERIC(12,2) NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_supplier_changes_type') THEN
    ALTER TABLE public.supplier_stock_changes ADD CONSTRAINT chk_supplier_changes_type
      CHECK (change_type IN ('added', 'quantity', 'cost', 'missing', 'relisted'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_supplier_changes_product
  ON public.supplier_stock_changes (supplier_product_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_supplier_changes_run
  ON public.supplier_stock_changes (run_id);


-- ════════════════════════════════════════════════════════════════════════════
-- 7. supplier_sessions (encrypted cookie; service role only)
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.supplier_sessions (
  supplier_id        UUID PRIMARY KEY REFERENCES public.suppliers(id) ON DELETE CASCADE,
  cookie_ciphertext  TEXT NOT NULL,       -- AES-256-GCM, encrypted in the app
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_hint_at    TIMESTAMPTZ NULL     -- earliest cookie expiry, if the portal sent one
);


-- ════════════════════════════════════════════════════════════════════════════
-- 8. supplier_alerts (dedupe / throttle state)
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.supplier_alerts (
  supplier_id       UUID NOT NULL REFERENCES public.suppliers(id) ON DELETE CASCADE,
  alert_type        TEXT NOT NULL,
  is_active         BOOLEAN NOT NULL DEFAULT TRUE,
  first_raised_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_raised_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_notified_at  TIMESTAMPTZ NULL,
  resolved_at       TIMESTAMPTZ NULL,
  occurrences       INT NOT NULL DEFAULT 1,
  last_detail       TEXT NULL,
  PRIMARY KEY (supplier_id, alert_type)
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_supplier_alerts_type') THEN
    ALTER TABLE public.supplier_alerts ADD CONSTRAINT chk_supplier_alerts_type CHECK (
          alert_type IN ('auth_failed', 'blocked', 'repeated_failures', 'quarantined',
                         'parser_failure', 'stale', 'margin')
      AND (last_detail IS NULL OR char_length(last_detail) <= 500)
    );
  END IF;
END $$;


-- ════════════════════════════════════════════════════════════════════════════
-- 9. updated_at maintenance (suppliers, supplier_products)
-- ════════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION public.tg_supplier_touch_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_suppliers_touch ON public.suppliers;
CREATE TRIGGER trg_suppliers_touch
  BEFORE UPDATE ON public.suppliers
  FOR EACH ROW EXECUTE FUNCTION public.tg_supplier_touch_updated_at();

DROP TRIGGER IF EXISTS trg_supplier_products_touch ON public.supplier_products;
CREATE TRIGGER trg_supplier_products_touch
  BEFORE UPDATE ON public.supplier_products
  FOR EACH ROW EXECUTE FUNCTION public.tg_supplier_touch_updated_at();


-- ════════════════════════════════════════════════════════════════════════════
-- 10. RLS + grants
-- ════════════════════════════════════════════════════════════════════════════
ALTER TABLE public.suppliers               ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.supplier_products       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.supplier_product_links  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.supplier_sync_runs      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.supplier_sync_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.supplier_stock_changes  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.supplier_sessions       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.supplier_alerts         ENABLE ROW LEVEL SECURITY;

-- Admin read-only policies. No write policy exists on any of these tables.
DROP POLICY IF EXISTS "Admins read suppliers" ON public.suppliers;
CREATE POLICY "Admins read suppliers" ON public.suppliers
  FOR SELECT TO authenticated USING (public.is_admin());

DROP POLICY IF EXISTS "Admins read supplier products" ON public.supplier_products;
CREATE POLICY "Admins read supplier products" ON public.supplier_products
  FOR SELECT TO authenticated USING (public.is_admin());

DROP POLICY IF EXISTS "Admins read supplier links" ON public.supplier_product_links;
CREATE POLICY "Admins read supplier links" ON public.supplier_product_links
  FOR SELECT TO authenticated USING (public.is_admin());

DROP POLICY IF EXISTS "Admins read supplier runs" ON public.supplier_sync_runs;
CREATE POLICY "Admins read supplier runs" ON public.supplier_sync_runs
  FOR SELECT TO authenticated USING (public.is_admin());

DROP POLICY IF EXISTS "Admins read supplier snapshots" ON public.supplier_sync_snapshots;
CREATE POLICY "Admins read supplier snapshots" ON public.supplier_sync_snapshots
  FOR SELECT TO authenticated USING (public.is_admin());

DROP POLICY IF EXISTS "Admins read supplier changes" ON public.supplier_stock_changes;
CREATE POLICY "Admins read supplier changes" ON public.supplier_stock_changes
  FOR SELECT TO authenticated USING (public.is_admin());

DROP POLICY IF EXISTS "Admins read supplier alerts" ON public.supplier_alerts;
CREATE POLICY "Admins read supplier alerts" ON public.supplier_alerts
  FOR SELECT TO authenticated USING (public.is_admin());

-- supplier_sessions: deliberately NO policy at all.

REVOKE ALL ON public.suppliers, public.supplier_products, public.supplier_product_links,
              public.supplier_sync_runs, public.supplier_sync_snapshots,
              public.supplier_stock_changes, public.supplier_sessions,
              public.supplier_alerts
  FROM PUBLIC, anon, authenticated;

GRANT SELECT ON public.suppliers, public.supplier_products, public.supplier_product_links,
                public.supplier_sync_runs, public.supplier_sync_snapshots,
                public.supplier_stock_changes, public.supplier_alerts
  TO authenticated;

-- The sync worker reads/writes its encrypted session directly; everything else
-- it does goes through the step-2 RPCs. service_role bypasses RLS but still
-- needs table privileges.
GRANT SELECT, INSERT, UPDATE, DELETE ON public.supplier_sessions TO service_role;
GRANT SELECT ON public.suppliers, public.supplier_products, public.supplier_product_links,
                public.supplier_sync_runs, public.supplier_sync_snapshots,
                public.supplier_stock_changes, public.supplier_alerts
  TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.supplier_stock_changes_id_seq TO service_role;

REVOKE ALL ON FUNCTION public.tg_supplier_links_guard()      FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.tg_supplier_touch_updated_at() FROM PUBLIC, anon, authenticated;


-- ════════════════════════════════════════════════════════════════════════════
-- 11. Seed Eclipse: disabled, shadow mode, purchasing off
-- ════════════════════════════════════════════════════════════════════════════
INSERT INTO public.suppliers (code, name)
VALUES ('eclipse', 'Eclipse Perfumes Costa Rica')
ON CONFLICT (code) DO NOTHING;


-- ============================================================================
-- VERIFICATION (run after applying)
-- ============================================================================
-- 1. Eight tables, RLS on everywhere:
--    SELECT relname, relrowsecurity FROM pg_class
--     WHERE relname IN ('suppliers','supplier_products','supplier_product_links',
--                       'supplier_sync_runs','supplier_sync_snapshots',
--                       'supplier_stock_changes','supplier_sessions','supplier_alerts');
--    -- 8 rows, all relrowsecurity = true
--
-- 2. Eclipse seeded and fully OFF:
--    SELECT code, is_enabled, sync_enabled, shadow_mode, purchasing_enabled
--      FROM public.suppliers;   -- eclipse | f | f | t | f
--
-- 3. Nothing is readable by anon, sessions not even by authenticated:
--    SELECT has_table_privilege('anon','public.supplier_products','SELECT'),          -- false
--           has_table_privilege('anon','public.suppliers','SELECT'),                  -- false
--           has_table_privilege('authenticated','public.supplier_sessions','SELECT'), -- false
--           has_table_privilege('authenticated','public.supplier_products','INSERT'); -- false
--
-- 4. Full behavioural suite (after all four supplier migrations):
--    supabase/tests/20261130000100_supplier_inventory_test.sql
-- ============================================================================
