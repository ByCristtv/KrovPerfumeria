-- ============================================================================
-- 00_staging.sql — catalog sync, step 1 of 4  (TESTING project ONLY)
-- ============================================================================
-- Target: KrovPerfumeria TESTING (phhrvqqlvgapbiodwpwy). NEVER run on production.
--
-- WHAT IT CREATES (all inside the private schema `catalog_sync`; nothing in
-- `public` is created, altered or written):
--   * 6 staging tables shaped like the production exports (no FKs, no CHECKs,
--     every column nullable, product_type as TEXT) so the raw export always
--     loads and every problem is REPORTED by the dry run instead of failing.
--   * collision_ack — optional, manual acknowledgements for UUID collisions.
--   * apply_log     — per-step audit of 02_apply.sql runs.
--   * The matching engine as views (v_*_map, v_issues, v_testing_only,
--     v_env_checks). 01_dry_run.sql and 02_apply.sql both read these views,
--     so the report and the write path can never disagree.
--
-- SECURITY: `catalog_sync` is not in PostgREST's exposed schemas, and every
-- privilege is revoked from PUBLIC / anon / authenticated / service_role.
-- Only the `postgres` role (the SQL editor) can use it.
--
-- RE-RUNNABLE: tables use IF NOT EXISTS (staged data is preserved); views and
-- the helper function are dropped and recreated (no CASCADE — dropped in
-- dependency order).
-- ============================================================================

BEGIN;

CREATE SCHEMA IF NOT EXISTS catalog_sync;
COMMENT ON SCHEMA catalog_sync IS
  'Private staging area for the production → testing catalog sync. Not exposed to the API. Safe to drop when done.';

REVOKE ALL ON SCHEMA catalog_sync FROM PUBLIC;
REVOKE ALL ON SCHEMA catalog_sync FROM anon, authenticated, service_role;


-- ────────────────────────────────────────────────────────────────────────────
-- 1. Staging tables (production rows, production UUIDs)
-- ────────────────────────────────────────────────────────────────────────────
-- Column lists mirror the production export headers exactly. The PRIMARY KEYs
-- exist only to make an accidental double load fail loudly.

CREATE TABLE IF NOT EXISTS catalog_sync.brands (
  id          uuid PRIMARY KEY,
  name        text,
  slug        text,
  logo_url    text,
  description text,
  is_active   boolean,
  created_at  timestamptz,
  updated_at  timestamptz
);

CREATE TABLE IF NOT EXISTS catalog_sync.categories (
  id          uuid PRIMARY KEY,
  name        text,
  slug        text,
  description text,
  image_url   text,
  parent_id   uuid,
  "position"  integer,
  is_active   boolean,
  created_at  timestamptz,
  updated_at  timestamptz
);

CREATE TABLE IF NOT EXISTS catalog_sync.products (
  id                  uuid PRIMARY KEY,
  name                text,
  slug                text,
  brand_id            uuid,
  description         text,
  notes_top           text,
  notes_middle        text,
  notes_base          text,
  gender              text,
  concentration       text,
  featured_variant_id uuid,
  is_active           boolean,
  created_at          timestamptz,
  updated_at          timestamptz,
  decant_stock_ml     numeric,
  is_trending         boolean
);

CREATE TABLE IF NOT EXISTS catalog_sync.product_categories (
  product_id  uuid NOT NULL,
  category_id uuid NOT NULL,
  PRIMARY KEY (product_id, category_id)
);

CREATE TABLE IF NOT EXISTS catalog_sync.product_variants (
  id                     uuid PRIMARY KEY,
  product_id             uuid,
  product_type           text,          -- TEXT on purpose: unknown enum values are reported, not rejected at load
  size_ml                numeric,
  price                  numeric,
  offer_price            numeric,
  is_on_offer            boolean,
  stock                  integer,
  sku                    text,
  is_active              boolean,
  "position"             integer,
  created_at             timestamptz,
  updated_at             timestamptz,
  is_wholesale_enabled   boolean,
  wholesale_price        numeric,
  min_wholesale_quantity integer,
  supplier_available     boolean,
  supplier_checked_at    timestamptz
);

CREATE TABLE IF NOT EXISTS catalog_sync.product_images (
  id          uuid PRIMARY KEY,
  product_id  uuid,
  url         text,
  alt_text    text,
  "position"  integer,
  created_at  timestamptz,
  variant_id  uuid
);

-- Lookup indexes for the matching views (staging only).
CREATE INDEX IF NOT EXISTS cs_brands_slug_idx      ON catalog_sync.brands (slug);
CREATE INDEX IF NOT EXISTS cs_categories_slug_idx  ON catalog_sync.categories (slug);
CREATE INDEX IF NOT EXISTS cs_products_slug_idx    ON catalog_sync.products (slug);
CREATE INDEX IF NOT EXISTS cs_variants_sku_idx     ON catalog_sync.product_variants (sku);
CREATE INDEX IF NOT EXISTS cs_variants_product_idx ON catalog_sync.product_variants (product_id);
CREATE INDEX IF NOT EXISTS cs_images_product_idx   ON catalog_sync.product_images (product_id);

-- Manual acknowledgement of a UUID collision (production UUID already used in
-- testing by a DIFFERENT record). Adding a row downgrades that collision from
-- BLOCKING to INFO; the production record is then inserted under a NEW UUID
-- (or kept on its natural-key match). Only add rows after reviewing them.
CREATE TABLE IF NOT EXISTS catalog_sync.collision_ack (
  entity  text NOT NULL CHECK (entity IN ('brand', 'category', 'product', 'variant')),
  prod_id uuid NOT NULL,
  note    text,
  acked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (entity, prod_id)
);

CREATE TABLE IF NOT EXISTS catalog_sync.apply_log (
  seq      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id   uuid        NOT NULL,
  ran_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  mode     text        NOT NULL,
  step     text        NOT NULL,
  expected bigint,
  affected bigint,
  ok       boolean     NOT NULL
);


-- ────────────────────────────────────────────────────────────────────────────
-- 2. Drop views + helper (dependency order, no CASCADE) so they can be rebuilt
-- ────────────────────────────────────────────────────────────────────────────
DROP FUNCTION IF EXISTS catalog_sync.log_step(uuid, text, text, bigint, bigint, boolean);
DROP VIEW IF EXISTS catalog_sync.v_issues;
DROP VIEW IF EXISTS catalog_sync.v_testing_only;
DROP VIEW IF EXISTS catalog_sync.v_env_checks;
DROP VIEW IF EXISTS catalog_sync.v_product_category_map;
DROP VIEW IF EXISTS catalog_sync.v_image_map;
DROP VIEW IF EXISTS catalog_sync.v_featured_map;
DROP VIEW IF EXISTS catalog_sync.v_variant_map;
DROP VIEW IF EXISTS catalog_sync.v_product_map;
DROP VIEW IF EXISTS catalog_sync.v_brand_map;
DROP VIEW IF EXISTS catalog_sync.v_category_map;


-- ────────────────────────────────────────────────────────────────────────────
-- 3. Matching engine
-- ────────────────────────────────────────────────────────────────────────────
-- Shared conventions for every v_*_map view:
--   prod_id     production UUID (staging row)
--   test_id     the EXISTING testing row it is the same entity as (NULL = new)
--   new_id      UUID to use on insert: the production UUID when it is free in
--               testing; NULL means "generate one" (only possible after a
--               collision has been acknowledged)
--   conflict    NULL, or the BLOCKING reason code
--   action      insert | update | match | conflict  (+ skip_gender, reconcile info)
--   changed_fields  comma list of columns that differ (updates only)
--
-- "Defaulted" NOT NULL columns (is_active, position, is_trending, stock, …)
-- fall back to the testing value when the production value is NULL, so a
-- column missing from a future export can never null-out or block data.

-- 3.1 Brands — matched by slug, then by case-insensitive name (both UNIQUE).
CREATE VIEW catalog_sync.v_brand_map AS
WITH base AS (
  SELECT s.id, s.name, s.slug,
         (SELECT t.id FROM public.brands t WHERE t.slug = s.slug)                       AS t_by_slug,
         (SELECT count(*) FROM public.brands t WHERE lower(t.name) = lower(s.name))     AS n_by_name,
         (SELECT t.id FROM public.brands t WHERE lower(t.name) = lower(s.name)
           ORDER BY t.id LIMIT 1)                                                       AS t_by_name,
         EXISTS (SELECT 1 FROM public.brands t WHERE t.id = s.id)                       AS id_in_testing,
         EXISTS (SELECT 1 FROM catalog_sync.collision_ack a
                  WHERE a.entity = 'brand' AND a.prod_id = s.id)                        AS acked
    FROM catalog_sync.brands s
), res AS (
  SELECT b.*,
         CASE WHEN b.t_by_slug IS NOT NULL THEN b.t_by_slug
              WHEN b.n_by_name = 1        THEN b.t_by_name END                          AS test_id,
         CASE WHEN b.t_by_slug IS NOT NULL THEN 'slug'
              WHEN b.n_by_name = 1        THEN 'name' END                               AS match_method
    FROM base b
), cmp AS (
  SELECT r.id AS prod_id, r.slug AS prod_slug, r.name AS prod_name,
         r.test_id, r.match_method, r.id_in_testing, r.acked,
         CASE WHEN r.test_id IS NULL AND NOT r.id_in_testing THEN r.id END             AS new_id,
         t.slug AS test_slug, t.name AS test_name,
         CASE
           WHEN r.name IS NULL OR r.slug IS NULL
             THEN 'missing_required_value'
           WHEN r.t_by_slug IS NULL AND r.n_by_name > 1
             THEN 'ambiguous_name_match'
           WHEN r.test_id IS NOT NULL
                AND (SELECT count(*) FROM res x WHERE x.test_id = r.test_id) > 1
             THEN 'several_production_rows_match_one_testing_row'
           WHEN r.test_id IS NOT NULL
                AND EXISTS (SELECT 1 FROM public.brands o WHERE o.name = r.name AND o.id <> r.test_id)
             THEN 'name_owned_by_other_testing_brand'
           WHEN r.id_in_testing AND r.test_id IS DISTINCT FROM r.id AND NOT r.acked
             THEN 'uuid_collision'
         END                                                                            AS conflict,
         CASE WHEN r.test_id IS NULL THEN '' ELSE concat_ws(', ',
           CASE WHEN t.slug        IS DISTINCT FROM s.slug                            THEN 'slug' END,
           CASE WHEN t.name        IS DISTINCT FROM s.name                            THEN 'name' END,
           CASE WHEN t.logo_url    IS DISTINCT FROM s.logo_url                        THEN 'logo_url' END,
           CASE WHEN t.description IS DISTINCT FROM s.description                     THEN 'description' END,
           CASE WHEN t.is_active   IS DISTINCT FROM COALESCE(s.is_active, t.is_active) THEN 'is_active' END)
         END                                                                            AS changed_fields
    FROM res r
    JOIN catalog_sync.brands s ON s.id = r.id
    LEFT JOIN public.brands t  ON t.id = r.test_id
)
SELECT c.*,
       CASE WHEN c.conflict IS NOT NULL THEN 'conflict'
            WHEN c.test_id IS NULL      THEN 'insert'
            WHEN c.changed_fields <> '' THEN 'update'
            ELSE 'match' END                                                            AS action
  FROM cmp c;


-- 3.2 Categories — like brands, plus parent remapping and the gender rule:
--     hombre/mujer/unisex are NEVER inserted, updated or linked (the
--     trg_reject_gender_product_category trigger rejects such links).
CREATE VIEW catalog_sync.v_category_map AS
WITH base AS (
  SELECT s.id, s.name, s.slug, s.parent_id,
         (SELECT t.id FROM public.categories t WHERE t.slug = s.slug)                   AS t_by_slug,
         (SELECT count(*) FROM public.categories t WHERE lower(t.name) = lower(s.name)) AS n_by_name,
         (SELECT t.id FROM public.categories t WHERE lower(t.name) = lower(s.name)
           ORDER BY t.id LIMIT 1)                                                       AS t_by_name,
         EXISTS (SELECT 1 FROM public.categories t WHERE t.id = s.id)                   AS id_in_testing,
         EXISTS (SELECT 1 FROM catalog_sync.collision_ack a
                  WHERE a.entity = 'category' AND a.prod_id = s.id)                     AS acked,
         s.slug IN ('hombre', 'mujer', 'unisex')                                        AS is_gender
    FROM catalog_sync.categories s
), res AS (
  SELECT b.*,
         CASE WHEN b.t_by_slug IS NOT NULL THEN b.t_by_slug
              WHEN b.n_by_name = 1        THEN b.t_by_name END                          AS test_id,
         CASE WHEN b.t_by_slug IS NOT NULL THEN 'slug'
              WHEN b.n_by_name = 1        THEN 'name' END                               AS match_method
    FROM base b
), res2 AS (
  SELECT r.*,
         CASE WHEN r.test_id IS NULL AND NOT r.id_in_testing THEN r.id END             AS new_id
    FROM res r
), cmp AS (
  SELECT r.id AS prod_id, r.slug AS prod_slug, r.name AS prod_name,
         r.test_id, r.match_method, r.new_id, r.id_in_testing, r.acked, r.is_gender,
         t.slug AS test_slug, t.name AS test_name,
         r.parent_id AS prod_parent_id,
         COALESCE(p.test_id, p.new_id)                                                  AS parent_target,
         CASE
           WHEN r.is_gender THEN NULL
           WHEN r.name IS NULL OR r.slug IS NULL
             THEN 'missing_required_value'
           WHEN r.t_by_slug IS NULL AND r.n_by_name > 1
             THEN 'ambiguous_name_match'
           WHEN r.test_id IS NOT NULL
                AND (SELECT count(*) FROM res x WHERE x.test_id = r.test_id) > 1
             THEN 'several_production_rows_match_one_testing_row'
           WHEN t.slug IN ('hombre', 'mujer', 'unisex')
             THEN 'maps_to_testing_gender_category'
           WHEN r.test_id IS NOT NULL
                AND EXISTS (SELECT 1 FROM public.categories o WHERE o.name = r.name AND o.id <> r.test_id)
             THEN 'name_owned_by_other_testing_category'
           WHEN r.parent_id IS NOT NULL AND p.id IS NULL
             THEN 'parent_not_in_staging'
           WHEN r.parent_id IS NOT NULL AND p.is_gender
             THEN 'parent_is_gender_category'
           WHEN r.id_in_testing AND r.test_id IS DISTINCT FROM r.id AND NOT r.acked
             THEN 'uuid_collision'
         END                                                                            AS conflict,
         CASE WHEN r.test_id IS NULL THEN '' ELSE concat_ws(', ',
           CASE WHEN t.slug        IS DISTINCT FROM s.slug                              THEN 'slug' END,
           CASE WHEN t.name        IS DISTINCT FROM s.name                              THEN 'name' END,
           CASE WHEN t.description IS DISTINCT FROM s.description                       THEN 'description' END,
           CASE WHEN t.image_url   IS DISTINCT FROM s.image_url                         THEN 'image_url' END,
           CASE WHEN t."position"  IS DISTINCT FROM COALESCE(s."position", t."position") THEN 'position' END,
           CASE WHEN t.is_active   IS DISTINCT FROM COALESCE(s.is_active, t.is_active)  THEN 'is_active' END)
         END                                                                            AS changed_fields,
         (r.test_id IS NOT NULL
          AND t.parent_id IS DISTINCT FROM COALESCE(p.test_id, p.new_id))               AS parent_changed
    FROM res2 r
    JOIN catalog_sync.categories s ON s.id = r.id
    LEFT JOIN res2 p               ON p.id = r.parent_id
    LEFT JOIN public.categories t  ON t.id = r.test_id
)
SELECT c.*,
       CASE WHEN c.is_gender                               THEN 'skip_gender'
            WHEN c.conflict IS NOT NULL                    THEN 'conflict'
            WHEN c.test_id IS NULL                         THEN 'insert'
            WHEN c.changed_fields <> '' OR c.parent_changed THEN 'update'
            ELSE 'match' END                                                            AS action
  FROM cmp c;


-- 3.3 Products — matched by slug (UNIQUE). Names are never used for matching.
--     featured_variant_id is handled separately (v_featured_map).
CREATE VIEW catalog_sync.v_product_map AS
WITH base AS (
  SELECT s.id,
         (SELECT t.id FROM public.products t WHERE t.slug = s.slug)                     AS t_by_slug,
         EXISTS (SELECT 1 FROM public.products t WHERE t.id = s.id)                     AS id_in_testing,
         EXISTS (SELECT 1 FROM catalog_sync.collision_ack a
                  WHERE a.entity = 'product' AND a.prod_id = s.id)                      AS acked
    FROM catalog_sync.products s
), cmp AS (
  SELECT s.id AS prod_id, s.slug AS prod_slug, s.name AS prod_name,
         b.t_by_slug AS test_id,
         CASE WHEN b.t_by_slug IS NOT NULL THEN 'slug' END                              AS match_method,
         CASE WHEN b.t_by_slug IS NULL AND NOT b.id_in_testing THEN s.id END           AS new_id,
         b.id_in_testing, b.acked,
         s.brand_id AS prod_brand_id,
         bm.prod_id IS NOT NULL                                                         AS brand_in_staging,
         COALESCE(bm.test_id, bm.new_id)                                                AS brand_target,
         t.slug AS test_slug, t.name AS test_name,
         t.decant_stock_ml                                                              AS test_decant_stock_ml,
         COALESCE(s.decant_stock_ml, t.decant_stock_ml, 0)                              AS prod_decant_stock_ml,
         CASE
           WHEN s.name IS NULL OR s.slug IS NULL OR s.brand_id IS NULL
             THEN 'missing_required_value'
           WHEN bm.prod_id IS NULL
             THEN 'brand_not_in_staging'
           WHEN bm.action = 'conflict'
             THEN 'brand_has_conflict'
           WHEN s.gender IS NOT NULL AND s.gender NOT IN ('masculine', 'feminine', 'unisex')
             THEN 'invalid_gender'
           WHEN s.concentration IS NOT NULL
                AND s.concentration NOT IN ('EDT', 'EDP', 'Parfum', 'Cologne', 'Other')
             THEN 'invalid_concentration'
           WHEN s.decant_stock_ml < 0
             THEN 'negative_decant_stock_ml'
           WHEN b.id_in_testing AND b.t_by_slug IS DISTINCT FROM s.id AND NOT b.acked
             THEN 'uuid_collision'
         END                                                                            AS conflict,
         CASE WHEN b.t_by_slug IS NULL THEN '' ELSE concat_ws(', ',
           CASE WHEN t.name            IS DISTINCT FROM s.name                                     THEN 'name' END,
           CASE WHEN t.brand_id        IS DISTINCT FROM COALESCE(bm.test_id, bm.new_id)            THEN 'brand_id' END,
           CASE WHEN t.description     IS DISTINCT FROM s.description                              THEN 'description' END,
           CASE WHEN t.notes_top       IS DISTINCT FROM s.notes_top                                THEN 'notes_top' END,
           CASE WHEN t.notes_middle    IS DISTINCT FROM s.notes_middle                             THEN 'notes_middle' END,
           CASE WHEN t.notes_base      IS DISTINCT FROM s.notes_base                               THEN 'notes_base' END,
           CASE WHEN t.gender          IS DISTINCT FROM s.gender                                   THEN 'gender' END,
           CASE WHEN t.concentration   IS DISTINCT FROM s.concentration                            THEN 'concentration' END,
           CASE WHEN t.is_active       IS DISTINCT FROM COALESCE(s.is_active, t.is_active)         THEN 'is_active' END,
           CASE WHEN t.decant_stock_ml IS DISTINCT FROM COALESCE(s.decant_stock_ml, t.decant_stock_ml) THEN 'decant_stock_ml' END,
           CASE WHEN t.is_trending     IS DISTINCT FROM COALESCE(s.is_trending, t.is_trending)     THEN 'is_trending' END)
         END                                                                            AS changed_fields
    FROM catalog_sync.products s
    JOIN base b                         ON b.id = s.id
    LEFT JOIN catalog_sync.v_brand_map bm ON bm.prod_id = s.brand_id
    LEFT JOIN public.products t         ON t.id = b.t_by_slug
)
SELECT c.*,
       CASE WHEN c.conflict IS NOT NULL THEN 'conflict'
            WHEN c.test_id IS NULL      THEN 'insert'
            WHEN c.changed_fields <> '' THEN 'update'
            ELSE 'match' END                                                            AS action
  FROM cmp c;


-- 3.4 Variants — matched by SKU (UNIQUE) inside the already-matched product.
--     SKU reconciliation (approved rule): when no testing variant has the
--     production SKU, an existing variant of the SAME matched product with the
--     SAME product_type and size_ml, whose SKU is not used by any production
--     variant, is the same entity — only if there is exactly ONE such
--     candidate and no other production variant claims it. Its UUID is kept
--     and only its SKU (and other fields) are updated.
CREATE VIEW catalog_sync.v_variant_map AS
WITH base AS (
  SELECT s.id AS prod_id, s.sku AS prod_sku, s.product_id AS prod_product_id,
         s.product_type AS prod_type, s.size_ml AS prod_size,
         pm.prod_id IS NOT NULL                                                         AS product_in_staging,
         pm.action                                                                      AS product_action,
         pm.prod_slug                                                                   AS product_slug,
         pm.test_id                                                                     AS product_test_id,
         COALESCE(pm.test_id, pm.new_id)                                                AS product_target,
         sh.id AS sku_hit_id, sh.product_id AS sku_hit_product_id,
         EXISTS (SELECT 1 FROM public.product_variants t WHERE t.id = s.id)             AS id_in_testing,
         EXISTS (SELECT 1 FROM catalog_sync.collision_ack a
                  WHERE a.entity = 'variant' AND a.prod_id = s.id)                      AS acked
    FROM catalog_sync.product_variants s
    LEFT JOIN catalog_sync.v_product_map pm ON pm.prod_id = s.product_id
    LEFT JOIN public.product_variants sh    ON sh.sku = s.sku
), cand AS (
  SELECT b.*,
         CASE WHEN b.sku_hit_id IS NULL AND b.product_test_id IS NOT NULL THEN
           (SELECT count(*) FROM public.product_variants v
             WHERE v.product_id = b.product_test_id
               AND v.product_type::text = b.prod_type
               AND v.size_ml = b.prod_size
               AND NOT EXISTS (SELECT 1 FROM catalog_sync.product_variants x WHERE x.sku = v.sku))
         ELSE 0 END                                                                     AS n_candidates,
         CASE WHEN b.sku_hit_id IS NULL AND b.product_test_id IS NOT NULL THEN
           (SELECT v.id FROM public.product_variants v
             WHERE v.product_id = b.product_test_id
               AND v.product_type::text = b.prod_type
               AND v.size_ml = b.prod_size
               AND NOT EXISTS (SELECT 1 FROM catalog_sync.product_variants x WHERE x.sku = v.sku)
             ORDER BY v.id LIMIT 1)
         END                                                                            AS candidate_id
    FROM base b
), res AS (
  SELECT c.*,
         CASE WHEN c.sku_hit_id IS NULL AND c.n_candidates = 1
              THEN count(*) OVER (PARTITION BY c.candidate_id) ELSE 0 END               AS candidate_claims,
         CASE WHEN c.sku_hit_id IS NOT NULL AND c.sku_hit_product_id = c.product_test_id
                THEN c.sku_hit_id
              WHEN c.sku_hit_id IS NULL AND c.n_candidates = 1
                THEN c.candidate_id END                                                 AS test_id,
         CASE WHEN c.sku_hit_id IS NOT NULL AND c.sku_hit_product_id = c.product_test_id
                THEN 'sku'
              WHEN c.sku_hit_id IS NULL AND c.n_candidates = 1
                THEN 'reconciled' END                                                   AS match_method
    FROM cand c
), cmp AS (
  SELECT r.prod_id, r.prod_sku, r.prod_product_id, r.product_slug, r.product_action,
         r.product_test_id, r.product_target,
         r.prod_type, r.prod_size,
         r.test_id, r.match_method, r.n_candidates, r.candidate_id, r.id_in_testing, r.acked,
         CASE WHEN r.test_id IS NULL AND NOT r.id_in_testing THEN r.prod_id END        AS new_id,
         t.sku AS test_sku, t.product_type::text AS test_type, t.size_ml AS test_size,
         t.stock AS test_stock,
         COALESCE(s.stock, t.stock, 0)                                                  AS prod_stock,
         CASE WHEN r.test_id IS NULL THEN 0 ELSE
           (SELECT count(*) FROM public.order_items x            WHERE x.variant_id = r.test_id)
         + (SELECT count(*) FROM public.cart_items x             WHERE x.variant_id = r.test_id)
         + (SELECT count(*) FROM public.stock_movements x        WHERE x.variant_id = r.test_id)
         + (SELECT count(*) FROM public.decant_transformations x WHERE x.source_variant_id = r.test_id)
         + (SELECT count(*) FROM public.order_combo_deductions x WHERE x.combo_variant_id = r.test_id)
         + (SELECT count(*) FROM public.supplier_product_links x WHERE x.variant_id = r.test_id)
         + (SELECT count(*) FROM public.supplier_allocations x   WHERE x.variant_id = r.test_id)
         END                                                                            AS business_refs,
         CASE
           WHEN s.sku IS NULL OR s.product_id IS NULL OR s.product_type IS NULL
                OR s.size_ml IS NULL OR s.price IS NULL
             THEN 'missing_required_value'
           WHEN NOT r.product_in_staging
             THEN 'product_not_in_staging'
           WHEN r.product_action = 'conflict'
             THEN 'product_has_conflict'
           WHEN s.product_type NOT IN (SELECT unnest(enum_range(NULL::public.product_type))::text)
             THEN 'invalid_product_type'
           WHEN s.size_ml <= 0 OR s.price <= 0 OR s.offer_price <= 0 OR COALESCE(s.stock, 0) < 0
             THEN 'violates_value_check'
           WHEN s.product_type IN ('decant', 'decant_combo') AND COALESCE(s.stock, t.stock, 0) <> 0
             THEN 'decant_with_stock'
           WHEN s.product_type IN ('decant', 'decant_combo') AND COALESCE(s.supplier_available, false)
             THEN 'decant_supplier_available'
           WHEN r.sku_hit_id IS NOT NULL AND r.sku_hit_product_id IS DISTINCT FROM r.product_test_id
             THEN 'sku_belongs_to_other_product'
           WHEN r.sku_hit_id IS NULL AND r.n_candidates > 1
             THEN 'ambiguous_reconciliation'
           WHEN r.sku_hit_id IS NULL AND r.n_candidates = 1 AND r.candidate_claims > 1
             THEN 'reconciliation_candidate_claimed_twice'
           WHEN r.id_in_testing AND r.test_id IS DISTINCT FROM r.prod_id AND NOT r.acked
             THEN 'uuid_collision'
         END                                                                            AS conflict,
         CASE WHEN r.test_id IS NULL THEN '' ELSE concat_ws(', ',
           CASE WHEN t.sku                    IS DISTINCT FROM s.sku                                         THEN 'sku' END,
           CASE WHEN t.product_type::text     IS DISTINCT FROM s.product_type                                THEN 'product_type' END,
           CASE WHEN t.size_ml                IS DISTINCT FROM s.size_ml                                     THEN 'size_ml' END,
           CASE WHEN t.price                  IS DISTINCT FROM s.price                                       THEN 'price' END,
           CASE WHEN t.offer_price            IS DISTINCT FROM s.offer_price                                 THEN 'offer_price' END,
           CASE WHEN t.is_on_offer            IS DISTINCT FROM COALESCE(s.is_on_offer, t.is_on_offer)        THEN 'is_on_offer' END,
           CASE WHEN t.stock                  IS DISTINCT FROM COALESCE(s.stock, t.stock)                    THEN 'stock' END,
           CASE WHEN t.is_active              IS DISTINCT FROM COALESCE(s.is_active, t.is_active)            THEN 'is_active' END,
           CASE WHEN t."position"             IS DISTINCT FROM COALESCE(s."position", t."position")          THEN 'position' END,
           CASE WHEN t.is_wholesale_enabled   IS DISTINCT FROM COALESCE(s.is_wholesale_enabled, t.is_wholesale_enabled) THEN 'is_wholesale_enabled' END,
           CASE WHEN t.wholesale_price        IS DISTINCT FROM s.wholesale_price                             THEN 'wholesale_price' END,
           CASE WHEN t.min_wholesale_quantity IS DISTINCT FROM s.min_wholesale_quantity                      THEN 'min_wholesale_quantity' END,
           CASE WHEN t.supplier_available     IS DISTINCT FROM COALESCE(s.supplier_available, t.supplier_available) THEN 'supplier_available' END,
           CASE WHEN t.supplier_checked_at    IS DISTINCT FROM s.supplier_checked_at                         THEN 'supplier_checked_at' END)
         END                                                                            AS changed_fields
    FROM res r
    JOIN catalog_sync.product_variants s ON s.id = r.prod_id
    LEFT JOIN public.product_variants t  ON t.id = r.test_id
)
SELECT c.*,
       CASE WHEN c.conflict IS NOT NULL THEN 'conflict'
            WHEN c.test_id IS NULL      THEN 'insert'
            WHEN c.changed_fields <> '' THEN 'update'
            ELSE 'match' END                                                            AS action
  FROM cmp c;


-- 3.5 Featured variants — assigned LAST (products ↔ variants FKs are circular).
CREATE VIEW catalog_sync.v_featured_map AS
SELECT pm.prod_id                                   AS prod_product_id,
       pm.prod_slug,
       pm.test_id                                   AS product_test_id,
       s.featured_variant_id                        AS prod_featured_variant_id,
       vm.test_id                                   AS featured_test_variant_id,
       t.featured_variant_id                        AS test_featured_variant_id,
       CASE
         WHEN s.featured_variant_id IS NULL THEN NULL
         WHEN vs.id IS NULL                  THEN 'featured_variant_not_in_staging'
         WHEN vs.product_id <> s.id          THEN 'featured_variant_belongs_to_other_product'
       END                                          AS conflict,
       CASE
         WHEN pm.action = 'conflict'                                     THEN 'conflict'
         WHEN s.featured_variant_id IS NULL AND t.featured_variant_id IS NULL THEN 'match'
         WHEN s.featured_variant_id IS NULL                              THEN 'clear'
         WHEN vs.id IS NULL OR vs.product_id <> s.id                     THEN 'conflict'
         WHEN vm.test_id IS NULL                                         THEN 'set'
         WHEN t.featured_variant_id IS DISTINCT FROM vm.test_id          THEN 'set'
         ELSE 'match'
       END                                          AS action
  FROM catalog_sync.v_product_map pm
  JOIN catalog_sync.products s               ON s.id = pm.prod_id
  LEFT JOIN catalog_sync.product_variants vs ON vs.id = s.featured_variant_id
  LEFT JOIN catalog_sync.v_variant_map vm    ON vm.prod_id = s.featured_variant_id
  LEFT JOIN public.products t                ON t.id = pm.test_id;


-- 3.6 Images — no natural key exists, so the key is (mapped product, url,
--     rank among identical urls of that product). Testing images are never
--     deleted; unmatched ones are reported.
CREATE VIEW catalog_sync.v_image_map AS
WITH s_img AS (
  SELECT s.*,
         row_number() OVER (PARTITION BY s.product_id, s.url ORDER BY s."position", s.created_at, s.id) AS rk,
         count(*)     OVER (PARTITION BY s.product_id, s.url)                                          AS n_same_url
    FROM catalog_sync.product_images s
), t_img AS (
  SELECT t.*,
         row_number() OVER (PARTITION BY t.product_id, t.url ORDER BY t."position", t.created_at, t.id) AS rk
    FROM public.product_images t
), cmp AS (
  SELECT s.id AS prod_id, s.product_id AS prod_product_id, s.url, s.variant_id AS prod_variant_id,
         s.n_same_url,
         pm.prod_slug,
         pm.action                                                                      AS product_action,
         pm.test_id                                                                     AS product_test_id,
         COALESCE(pm.test_id, pm.new_id)                                                AS product_target,
         COALESCE(vm.test_id, vm.new_id)                                                AS variant_target,
         t.id                                                                           AS test_id,
         EXISTS (SELECT 1 FROM public.product_images x WHERE x.id = s.id)               AS id_in_testing,
         CASE
           WHEN s.product_id IS NULL OR s.url IS NULL         THEN 'missing_required_value'
           WHEN pm.prod_id IS NULL                            THEN 'product_not_in_staging'
           WHEN pm.action = 'conflict'                        THEN 'product_has_conflict'
           WHEN s.variant_id IS NOT NULL AND vs.id IS NULL    THEN 'variant_not_in_staging'
           WHEN s.variant_id IS NOT NULL AND vs.product_id <> s.product_id
                                                              THEN 'variant_belongs_to_other_product'
           WHEN s.variant_id IS NOT NULL AND vm.action = 'conflict'
                                                              THEN 'variant_has_conflict'
         END                                                                            AS conflict,
         CASE WHEN t.id IS NULL THEN '' ELSE concat_ws(', ',
           CASE WHEN t.alt_text   IS DISTINCT FROM s.alt_text                           THEN 'alt_text' END,
           CASE WHEN t."position" IS DISTINCT FROM COALESCE(s."position", t."position") THEN 'position' END,
           CASE WHEN t.variant_id IS DISTINCT FROM COALESCE(vm.test_id, vm.new_id)      THEN 'variant_id' END)
         END                                                                            AS changed_fields
    FROM s_img s
    LEFT JOIN catalog_sync.v_product_map pm    ON pm.prod_id = s.product_id
    LEFT JOIN catalog_sync.product_variants vs ON vs.id = s.variant_id
    LEFT JOIN catalog_sync.v_variant_map vm    ON vm.prod_id = s.variant_id
    LEFT JOIN t_img t ON t.product_id = pm.test_id AND t.url = s.url AND t.rk = s.rk
)
SELECT c.*,
       CASE WHEN c.test_id IS NULL AND NOT c.id_in_testing THEN c.prod_id END          AS new_id,
       CASE WHEN c.conflict IS NOT NULL THEN 'conflict'
            WHEN c.test_id IS NULL      THEN 'insert'
            WHEN c.changed_fields <> '' THEN 'update'
            ELSE 'match' END                                                            AS action
  FROM cmp c;


-- 3.7 Product ↔ category links — insert-only; testing links are never removed.
CREATE VIEW catalog_sync.v_product_category_map AS
SELECT s.product_id                        AS prod_product_id,
       s.category_id                       AS prod_category_id,
       pm.prod_slug                        AS product_slug,
       cm.prod_slug                        AS category_slug,
       COALESCE(pm.test_id, pm.new_id)     AS product_target,
       COALESCE(cm.test_id, cm.new_id)     AS category_target,
       CASE
         WHEN pm.prod_id IS NULL     THEN 'product_not_in_staging'
         WHEN cm.prod_id IS NULL     THEN 'category_not_in_staging'
         WHEN pm.action = 'conflict' THEN 'product_has_conflict'
         WHEN cm.action = 'conflict' THEN 'category_has_conflict'
       END                                 AS conflict,
       CASE
         WHEN pm.prod_id IS NULL OR cm.prod_id IS NULL
              OR pm.action = 'conflict' OR cm.action = 'conflict'           THEN 'conflict'
         WHEN cm.action = 'skip_gender'
              OR cm.test_slug IN ('hombre', 'mujer', 'unisex')              THEN 'skip_gender'
         WHEN EXISTS (SELECT 1 FROM public.product_categories t
                       WHERE t.product_id = pm.test_id
                         AND t.category_id = cm.test_id)                    THEN 'match'
         ELSE 'insert'
       END                                 AS action
  FROM catalog_sync.product_categories s
  LEFT JOIN catalog_sync.v_product_map  pm ON pm.prod_id = s.product_id
  LEFT JOIN catalog_sync.v_category_map cm ON cm.prod_id = s.category_id;


-- 3.8 Environment checks — preconditions the apply relies on.
CREATE VIEW catalog_sync.v_env_checks AS
-- Staging must be loaded.
SELECT 'staging' AS entity, tbl AS key, 'staging_table_empty' AS code,
       CASE WHEN tbl IN ('brands', 'products', 'product_variants') THEN 'BLOCKING' ELSE 'WARNING' END AS severity,
       'catalog_sync.' || tbl || ' has no rows — load the production export first' AS detail
  FROM (VALUES ('brands',             (SELECT count(*) FROM catalog_sync.brands)),
               ('categories',         (SELECT count(*) FROM catalog_sync.categories)),
               ('products',           (SELECT count(*) FROM catalog_sync.products)),
               ('product_categories', (SELECT count(*) FROM catalog_sync.product_categories)),
               ('product_variants',   (SELECT count(*) FROM catalog_sync.product_variants)),
               ('product_images',     (SELECT count(*) FROM catalog_sync.product_images))) v(tbl, n)
 WHERE n = 0
UNION ALL
-- The stock-audit trigger must honour the transaction-local skip flag.
SELECT 'environment', 'public.log_stock_change', 'stock_audit_skip_flag_not_honoured', 'BLOCKING',
       'log_stock_change() does not check app.skip_stock_audit — syncing stock would write artificial stock_movements rows'
 WHERE NOT EXISTS (
   SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'log_stock_change'
      AND pg_get_functiondef(p.oid) LIKE '%app.skip_stock_audit%')
UNION ALL
-- Any trigger on the catalog tables this sync was not designed around.
SELECT 'environment', tg.tgrelid::regclass::text || '.' || tg.tgname, 'unexpected_trigger', 'WARNING',
       'Trigger not reviewed for this sync — check what it does before applying: '
       || pg_get_triggerdef(tg.oid)
  FROM pg_trigger tg
 WHERE NOT tg.tgisinternal
   AND tg.tgrelid IN ('public.brands'::regclass, 'public.categories'::regclass,
                      'public.products'::regclass, 'public.product_variants'::regclass,
                      'public.product_images'::regclass, 'public.product_categories'::regclass)
   AND tg.tgname NOT IN ('set_brands_updated_at', 'set_categories_updated_at',
                         'set_products_updated_at', 'set_variants_updated_at',
                         'on_variant_stock_change', 'trg_check_featured_variant',
                         'trg_reject_gender_product_category')
UNION ALL
-- Schema drift: a defaulted column that is NULL in every staged row was most
-- likely absent from the export. Testing values/defaults are kept for it.
SELECT 'staging', col, 'column_absent_from_export', 'WARNING',
       col || ' is NULL in every staged row — treated as "not exported": testing values/defaults are kept'
  FROM (VALUES
          ('brands.is_active',                     (SELECT count(is_active)            FROM catalog_sync.brands),           (SELECT count(*) FROM catalog_sync.brands)),
          ('categories.position',                  (SELECT count("position")           FROM catalog_sync.categories),       (SELECT count(*) FROM catalog_sync.categories)),
          ('categories.is_active',                 (SELECT count(is_active)            FROM catalog_sync.categories),       (SELECT count(*) FROM catalog_sync.categories)),
          ('products.is_active',                   (SELECT count(is_active)            FROM catalog_sync.products),         (SELECT count(*) FROM catalog_sync.products)),
          ('products.decant_stock_ml',             (SELECT count(decant_stock_ml)      FROM catalog_sync.products),         (SELECT count(*) FROM catalog_sync.products)),
          ('products.is_trending',                 (SELECT count(is_trending)          FROM catalog_sync.products),         (SELECT count(*) FROM catalog_sync.products)),
          ('product_variants.stock',               (SELECT count(stock)                FROM catalog_sync.product_variants), (SELECT count(*) FROM catalog_sync.product_variants)),
          ('product_variants.is_active',           (SELECT count(is_active)            FROM catalog_sync.product_variants), (SELECT count(*) FROM catalog_sync.product_variants)),
          ('product_variants.is_on_offer',         (SELECT count(is_on_offer)          FROM catalog_sync.product_variants), (SELECT count(*) FROM catalog_sync.product_variants)),
          ('product_variants.position',            (SELECT count("position")           FROM catalog_sync.product_variants), (SELECT count(*) FROM catalog_sync.product_variants)),
          ('product_variants.is_wholesale_enabled',(SELECT count(is_wholesale_enabled) FROM catalog_sync.product_variants), (SELECT count(*) FROM catalog_sync.product_variants)),
          ('product_variants.supplier_available',  (SELECT count(supplier_available)   FROM catalog_sync.product_variants), (SELECT count(*) FROM catalog_sync.product_variants)),
          ('product_images.position',              (SELECT count("position")           FROM catalog_sync.product_images),   (SELECT count(*) FROM catalog_sync.product_images))
       ) v(col, non_null, total)
 WHERE total > 0 AND non_null = 0;


-- 3.9 Testing-only catalog records (kept untouched; reported for manual review).
CREATE VIEW catalog_sync.v_testing_only AS
SELECT 'brand' AS entity, t.id AS test_id, t.slug AS key,
       (SELECT count(*) FROM public.products p WHERE p.brand_id = t.id) AS refs,
       'products using it: ' || (SELECT count(*) FROM public.products p WHERE p.brand_id = t.id) AS detail,
       false AS on_synced_product
  FROM public.brands t
 WHERE NOT EXISTS (SELECT 1 FROM catalog_sync.v_brand_map m WHERE m.test_id = t.id)
UNION ALL
SELECT 'category', t.id, t.slug,
       (SELECT count(*) FROM public.product_categories pc WHERE pc.category_id = t.id),
       'product links: ' || (SELECT count(*) FROM public.product_categories pc WHERE pc.category_id = t.id),
       false
  FROM public.categories t
 WHERE NOT EXISTS (SELECT 1 FROM catalog_sync.v_category_map m WHERE m.test_id = t.id)
UNION ALL
SELECT 'product', t.id, t.slug,
       (SELECT count(*) FROM public.order_items oi JOIN public.product_variants v ON v.id = oi.variant_id
         WHERE v.product_id = t.id)
       + (SELECT count(*) FROM public.decant_transformations d WHERE d.product_id = t.id)
       + (SELECT count(*) FROM public.product_combo_items ci WHERE t.id IN (ci.combo_product_id, ci.source_product_id)),
       'variants: ' || (SELECT count(*) FROM public.product_variants v WHERE v.product_id = t.id)
       || ', order lines: ' || (SELECT count(*) FROM public.order_items oi
                                  JOIN public.product_variants v ON v.id = oi.variant_id WHERE v.product_id = t.id)
       || ', decant transformations: ' || (SELECT count(*) FROM public.decant_transformations d WHERE d.product_id = t.id)
       || ', combo links: ' || (SELECT count(*) FROM public.product_combo_items ci
                                 WHERE t.id IN (ci.combo_product_id, ci.source_product_id)),
       false
  FROM public.products t
 WHERE NOT EXISTS (SELECT 1 FROM catalog_sync.v_product_map m WHERE m.test_id = t.id)
UNION ALL
SELECT 'variant', t.id, t.sku || ' (' || p.slug || ')',
       (SELECT count(*) FROM public.order_items x WHERE x.variant_id = t.id)
       + (SELECT count(*) FROM public.order_combo_deductions x WHERE x.combo_variant_id = t.id)
       + (SELECT count(*) FROM public.decant_transformations x WHERE x.source_variant_id = t.id)
       + (SELECT count(*) FROM public.cart_items x WHERE x.variant_id = t.id),
       'order lines: ' || (SELECT count(*) FROM public.order_items x WHERE x.variant_id = t.id)
       || ', combo deductions: ' || (SELECT count(*) FROM public.order_combo_deductions x WHERE x.combo_variant_id = t.id)
       || ', cart lines: ' || (SELECT count(*) FROM public.cart_items x WHERE x.variant_id = t.id)
       || ', product is synced: ' || (sp.test_id IS NOT NULL)::text,
       sp.test_id IS NOT NULL
  FROM public.product_variants t
  JOIN public.products p ON p.id = t.product_id
  LEFT JOIN (SELECT DISTINCT test_id FROM catalog_sync.v_product_map WHERE test_id IS NOT NULL) sp
         ON sp.test_id = t.product_id
 WHERE NOT EXISTS (SELECT 1 FROM catalog_sync.v_variant_map m WHERE m.test_id = t.id)
UNION ALL
SELECT 'image', t.id, p.slug || ' :: ' || t.url,
       0,
       CASE WHEN sp.test_id IS NOT NULL
            THEN 'testing-only image on a SYNCED product — will appear next to the production images (possible duplicate)'
            ELSE 'testing-only image on a testing-only product' END,
       sp.test_id IS NOT NULL
  FROM public.product_images t
  JOIN public.products p ON p.id = t.product_id
  LEFT JOIN (SELECT DISTINCT test_id FROM catalog_sync.v_product_map WHERE test_id IS NOT NULL) sp
         ON sp.test_id = t.product_id
 WHERE NOT EXISTS (SELECT 1 FROM catalog_sync.v_image_map m WHERE m.test_id = t.id)
UNION ALL
SELECT 'product_category', NULL, p.slug || ' → ' || c.slug,
       0, 'testing-only link (kept)', false
  FROM public.product_categories t
  JOIN public.products p   ON p.id = t.product_id
  JOIN public.categories c ON c.id = t.category_id
 WHERE NOT EXISTS (SELECT 1 FROM catalog_sync.v_product_category_map m
                    WHERE m.product_target = t.product_id AND m.category_target = t.category_id);


-- 3.10 Every issue in one place. BLOCKING rows make 02_apply.sql refuse.
CREATE VIEW catalog_sync.v_issues AS
SELECT 'brand' AS entity, prod_id::text AS prod_key, prod_slug AS key, test_id::text AS test_key,
       conflict AS code, 'BLOCKING' AS severity,
       'testing match: ' || COALESCE(test_slug, '—') || ' (' || COALESCE(match_method, 'none') || ')' AS detail
  FROM catalog_sync.v_brand_map WHERE conflict IS NOT NULL
UNION ALL
SELECT 'category', prod_id::text, prod_slug, test_id::text, conflict, 'BLOCKING',
       'testing match: ' || COALESCE(test_slug, '—') || ' (' || COALESCE(match_method, 'none') || ')'
  FROM catalog_sync.v_category_map WHERE conflict IS NOT NULL
UNION ALL
SELECT 'product', prod_id::text, prod_slug, test_id::text, conflict, 'BLOCKING',
       'brand in staging: ' || brand_in_staging::text
  FROM catalog_sync.v_product_map WHERE conflict IS NOT NULL
UNION ALL
SELECT 'variant', prod_id::text, prod_sku || ' (' || COALESCE(product_slug, '?') || ')',
       COALESCE(test_id, candidate_id)::text, conflict, 'BLOCKING',
       'type ' || COALESCE(prod_type, '?') || ', ' || COALESCE(prod_size::text, '?') || ' ml; '
       || 'testing sku: ' || COALESCE(test_sku, '—') || '; reconciliation candidates: ' || n_candidates
  FROM catalog_sync.v_variant_map WHERE conflict IS NOT NULL
UNION ALL
SELECT 'featured_variant', prod_product_id::text, prod_slug, product_test_id::text, conflict, 'BLOCKING',
       'production featured_variant_id: ' || COALESCE(prod_featured_variant_id::text, '—')
  FROM catalog_sync.v_featured_map WHERE conflict IS NOT NULL
UNION ALL
SELECT 'image', prod_id::text, COALESCE(prod_slug, '?') || ' :: ' || COALESCE(url, '?'), test_id::text,
       conflict, 'BLOCKING', 'production variant_id: ' || COALESCE(prod_variant_id::text, '—')
  FROM catalog_sync.v_image_map WHERE conflict IS NOT NULL
UNION ALL
SELECT 'product_category', prod_product_id::text || ' / ' || prod_category_id::text,
       COALESCE(product_slug, '?') || ' → ' || COALESCE(category_slug, '?'), NULL,
       conflict, 'BLOCKING', 'link cannot be mapped'
  FROM catalog_sync.v_product_category_map WHERE conflict IS NOT NULL
UNION ALL
SELECT entity, NULL, key, NULL, code, severity, detail FROM catalog_sync.v_env_checks
UNION ALL
-- Non-blocking notes
SELECT 'image', prod_id::text, COALESCE(prod_slug, '?') || ' :: ' || url, NULL,
       'uuid_in_use_new_uuid_will_be_generated', 'WARNING',
       'production image UUID already used by a different testing image'
  FROM catalog_sync.v_image_map WHERE action = 'insert' AND id_in_testing
UNION ALL
SELECT 'image', prod_id::text, COALESCE(prod_slug, '?') || ' :: ' || url, test_id::text,
       'duplicate_url_in_production', 'WARNING',
       n_same_url || ' production images of this product share this url'
  FROM catalog_sync.v_image_map WHERE n_same_url > 1
UNION ALL
SELECT 'image', test_id::text, key, test_id::text, 'testing_only_image_on_synced_product', 'WARNING', detail
  FROM catalog_sync.v_testing_only WHERE entity = 'image' AND on_synced_product
UNION ALL
SELECT 'variant', test_id::text, key, test_id::text, 'testing_only_variant_on_synced_product', 'WARNING', detail
  FROM catalog_sync.v_testing_only WHERE entity = 'variant' AND on_synced_product
UNION ALL
SELECT m.entity, m.prod_id::text, m.key, m.test_id::text, 'uuid_collision_acknowledged', 'INFO',
       'acknowledged in catalog_sync.collision_ack'
  FROM (SELECT 'brand' AS entity, prod_id, prod_slug AS key, test_id, id_in_testing, acked FROM catalog_sync.v_brand_map
        UNION ALL SELECT 'category', prod_id, prod_slug, test_id, id_in_testing, acked FROM catalog_sync.v_category_map
        UNION ALL SELECT 'product', prod_id, prod_slug, test_id, id_in_testing, acked FROM catalog_sync.v_product_map
        UNION ALL SELECT 'variant', prod_id, prod_sku, test_id, id_in_testing, acked FROM catalog_sync.v_variant_map) m
 WHERE m.acked AND m.id_in_testing AND m.test_id IS DISTINCT FROM m.prod_id
UNION ALL
SELECT 'product_category', prod_product_id::text || ' / ' || prod_category_id::text,
       COALESCE(product_slug, '?') || ' → ' || COALESCE(category_slug, '?'), NULL,
       'gender_link_skipped', 'INFO', 'gender lives in products.gender; gender category links are never inserted'
  FROM catalog_sync.v_product_category_map WHERE action = 'skip_gender';


-- ────────────────────────────────────────────────────────────────────────────
-- 4. Apply-log helper (used only by 02_apply.sql)
-- ────────────────────────────────────────────────────────────────────────────
CREATE FUNCTION catalog_sync.log_step(
  p_run uuid, p_mode text, p_step text, p_expected bigint, p_affected bigint, p_strict boolean
) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  v_ok boolean := NOT p_strict OR p_expected IS NOT DISTINCT FROM p_affected;
BEGIN
  INSERT INTO catalog_sync.apply_log (run_id, mode, step, expected, affected, ok)
  VALUES (p_run, p_mode, p_step, p_expected, p_affected, v_ok);
  IF NOT v_ok THEN
    RAISE EXCEPTION 'catalog_sync: step "%" affected % row(s), expected % — everything rolled back.',
      p_step, p_affected, p_expected;
  END IF;
END;
$$;


-- ────────────────────────────────────────────────────────────────────────────
-- 5. Lock the schema down (nothing here is for API roles)
-- ────────────────────────────────────────────────────────────────────────────
REVOKE ALL ON ALL TABLES    IN SCHEMA catalog_sync FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA catalog_sync FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA catalog_sync FROM PUBLIC, anon, authenticated, service_role;

COMMIT;


-- ============================================================================
-- VERIFICATION — run after this script (each should look as described)
-- ============================================================================
-- V1. Six staging tables + 2 support tables exist (expect 8 rows):
--   SELECT table_name FROM information_schema.tables
--    WHERE table_schema = 'catalog_sync' AND table_type = 'BASE TABLE' ORDER BY 1;
--
-- V2. Views exist (expect 10 rows):
--   SELECT table_name FROM information_schema.views WHERE table_schema = 'catalog_sync' ORDER BY 1;
--
-- V3. No API role can reach the schema (expect all false):
--   SELECT r, has_schema_privilege(r, 'catalog_sync', 'USAGE')
--     FROM unnest(ARRAY['anon','authenticated','service_role']) r;
--
-- V4. Staging is empty before the first load (expect 0 for each):
--   SELECT (SELECT count(*) FROM catalog_sync.brands) b, (SELECT count(*) FROM catalog_sync.products) p,
--          (SELECT count(*) FROM catalog_sync.product_variants) v, (SELECT count(*) FROM catalog_sync.product_images) i,
--          (SELECT count(*) FROM catalog_sync.categories) c, (SELECT count(*) FROM catalog_sync.product_categories) pc;
-- ============================================================================
