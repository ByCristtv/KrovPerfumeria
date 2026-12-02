-- ============================================================================
-- 02_apply.sql — catalog sync, step 4 of 4  (TESTING ONLY)
-- ============================================================================
-- Target: KrovPerfumeria TESTING (phhrvqqlvgapbiodwpwy). NEVER run on production.
--
-- TWO MODES — set c_mode below:
--   'REHEARSAL' (default)  performs every write and every validation, then
--                          RAISES on purpose so the whole transaction rolls
--                          back. The error text is the run summary.
--                          Expected output: ERROR … "REHEARSAL PASSED …".
--   'APPLY'                same, but commits. Output: the apply_log rows.
--
-- ATOMICITY: all work happens inside ONE DO block, which Postgres executes as
-- a single statement in a single transaction: any RAISE (gate, count
-- mismatch, failed validation, constraint error) rolls back EVERYTHING,
-- including the transaction-local audit-suppression setting.
--
-- WHAT IT WRITES (testing, public schema):
--   brands, categories, products, product_variants, product_images,
--   product_categories — INSERT of missing rows and UPDATE of matched rows
--   whose values differ. Nothing is ever deleted. No CASCADE, no TRUNCATE,
--   no constraint/trigger disabling. Testing-only records are not touched.
--   Plus catalog_sync.apply_log (audit of this run).
--
-- ORDER (products ↔ variants FKs are circular):
--   categories → category parents → brands → products (featured_variant_id
--   NULL) → variants → images → product_categories → featured variants.
--
-- STOCK: app.skip_stock_audit = '1' is set with set_config(…, is_local => true)
--   — it lives only until this transaction ends and is cleared explicitly
--   after the writes. No stock_movements rows are written; existing ones are
--   fingerprinted and verified unchanged.
--
-- IDEMPOTENT: matching is by natural keys, updates only touch rows whose
--   values differ, so a second run reports 0 inserts / 0 updates.
-- ============================================================================

DO $apply$
DECLARE
  -- ▼▼▼ Change to 'APPLY' only after 01_dry_run.sql says SAFE TO APPLY and a
  --     REHEARSAL run has passed. ▼▼▼
  c_mode CONSTANT text := 'APPLY';

  v_run   uuid := gen_random_uuid();
  v_n     bigint;
  v_exp   bigint;
  v_txt   text;
BEGIN
  IF c_mode NOT IN ('REHEARSAL', 'APPLY') THEN
    RAISE EXCEPTION 'c_mode must be REHEARSAL or APPLY (got %).', c_mode;
  END IF;
  IF to_regclass('catalog_sync.v_issues') IS NULL THEN
    RAISE EXCEPTION 'catalog_sync is not set up — run 00_staging.sql and 00b_load_production_data.sql first.';
  END IF;

  -- ══════════════════════════════════════════════════════════════════════════
  -- 1. Freeze the catalog + staging for the duration of the transaction
  -- ══════════════════════════════════════════════════════════════════════════
  -- SHARE ROW EXCLUSIVE: readers (the storefront) keep working; concurrent
  -- writers (admin edits, checkouts decrementing stock) wait until we finish,
  -- so the plan cannot go stale between the gate check and the writes.
  PERFORM set_config('lock_timeout', '15s', true);
  LOCK TABLE public.brands, public.categories, public.products,
             public.product_variants, public.product_images, public.product_categories
    IN SHARE ROW EXCLUSIVE MODE;
  LOCK TABLE catalog_sync.brands, catalog_sync.categories, catalog_sync.products,
             catalog_sync.product_variants, catalog_sync.product_images,
             catalog_sync.product_categories, catalog_sync.collision_ack
    IN SHARE MODE;

  -- ══════════════════════════════════════════════════════════════════════════
  -- 2. Gate — same views as the dry run
  -- ══════════════════════════════════════════════════════════════════════════
  SELECT count(*) INTO v_n FROM catalog_sync.v_issues WHERE severity = 'BLOCKING';
  IF v_n > 0 THEN
    RAISE EXCEPTION 'catalog_sync REFUSED: % BLOCKING issue(s). Nothing was written. Run 01_dry_run.sql and resolve section 02 first.', v_n;
  END IF;

  -- ══════════════════════════════════════════════════════════════════════════
  -- 3. Snapshot the plan (production id → testing id) — frozen for this run
  -- ══════════════════════════════════════════════════════════════════════════
  -- target_id = existing testing id (match) | production id when free (insert)
  --           | a generated id (insert after an acknowledged UUID collision).
  DROP TABLE IF EXISTS pg_temp.cs_brand, pg_temp.cs_category, pg_temp.cs_product,
                       pg_temp.cs_variant, pg_temp.cs_featured, pg_temp.cs_image,
                       pg_temp.cs_link, pg_temp.cs_count, pg_temp.cs_guard,
                       pg_temp.cs_links_before;

  CREATE TEMP TABLE cs_brand ON COMMIT DROP AS
    SELECT prod_id, test_id, action, changed_fields,
           COALESCE(test_id, new_id, gen_random_uuid()) AS target_id
      FROM catalog_sync.v_brand_map;

  CREATE TEMP TABLE cs_category ON COMMIT DROP AS
    SELECT prod_id, test_id, action, changed_fields, parent_changed,
           COALESCE(test_id, new_id, gen_random_uuid()) AS target_id
      FROM catalog_sync.v_category_map;

  CREATE TEMP TABLE cs_product ON COMMIT DROP AS
    SELECT prod_id, test_id, action, changed_fields,
           COALESCE(test_id, new_id, gen_random_uuid()) AS target_id
      FROM catalog_sync.v_product_map;

  CREATE TEMP TABLE cs_variant ON COMMIT DROP AS
    SELECT prod_id, test_id, action, changed_fields, match_method,
           COALESCE(test_id, new_id, gen_random_uuid()) AS target_id
      FROM catalog_sync.v_variant_map;

  CREATE TEMP TABLE cs_featured ON COMMIT DROP AS
    SELECT prod_product_id, action FROM catalog_sync.v_featured_map;

  CREATE TEMP TABLE cs_image ON COMMIT DROP AS
    SELECT prod_id, test_id, action, changed_fields,
           COALESCE(test_id, new_id, gen_random_uuid()) AS target_id
      FROM catalog_sync.v_image_map;

  CREATE TEMP TABLE cs_link ON COMMIT DROP AS
    SELECT prod_product_id, prod_category_id, action FROM catalog_sync.v_product_category_map;

  -- A generated target_id must not already exist (paranoia: gen_random_uuid).
  SELECT (SELECT count(*) FROM cs_brand    m JOIN public.brands           t ON t.id = m.target_id WHERE m.action = 'insert')
       + (SELECT count(*) FROM cs_category m JOIN public.categories       t ON t.id = m.target_id WHERE m.action = 'insert')
       + (SELECT count(*) FROM cs_product  m JOIN public.products         t ON t.id = m.target_id WHERE m.action = 'insert')
       + (SELECT count(*) FROM cs_variant  m JOIN public.product_variants t ON t.id = m.target_id WHERE m.action = 'insert')
       + (SELECT count(*) FROM cs_image    m JOIN public.product_images   t ON t.id = m.target_id WHERE m.action = 'insert')
    INTO v_n;
  IF v_n > 0 THEN
    RAISE EXCEPTION 'catalog_sync: % insert target id(s) already exist in testing — rolled back.', v_n;
  END IF;

  -- ══════════════════════════════════════════════════════════════════════════
  -- 4. Pre-write baselines for post-validation
  -- ══════════════════════════════════════════════════════════════════════════
  CREATE TEMP TABLE cs_count ON COMMIT DROP AS
    SELECT 'brands' AS tbl,             (SELECT count(*) FROM public.brands)             AS n_before,
           (SELECT count(*) FROM cs_brand    WHERE action = 'insert')                    AS n_insert
    UNION ALL SELECT 'categories',         (SELECT count(*) FROM public.categories),
           (SELECT count(*) FROM cs_category WHERE action = 'insert')
    UNION ALL SELECT 'products',           (SELECT count(*) FROM public.products),
           (SELECT count(*) FROM cs_product  WHERE action = 'insert')
    UNION ALL SELECT 'product_variants',   (SELECT count(*) FROM public.product_variants),
           (SELECT count(*) FROM cs_variant  WHERE action = 'insert')
    UNION ALL SELECT 'product_images',     (SELECT count(*) FROM public.product_images),
           (SELECT count(*) FROM cs_image    WHERE action = 'insert')
    UNION ALL SELECT 'product_categories', (SELECT count(*) FROM public.product_categories),
           (SELECT count(*) FROM cs_link     WHERE action = 'insert');

  CREATE TEMP TABLE cs_links_before ON COMMIT DROP AS
    SELECT product_id, category_id FROM public.product_categories;

  -- Content fingerprints (md5 of every row) of everything this sync must NOT
  -- change: business tables and the testing-only catalog records.
  CREATE TEMP TABLE cs_guard ON COMMIT DROP AS
    SELECT g.tbl, g.fp FROM (
      SELECT 'orders' AS tbl,                 (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.orders x)                 AS fp
      UNION ALL SELECT 'order_items',            (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.order_items x)
      UNION ALL SELECT 'cart_items',             (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.cart_items x)
      UNION ALL SELECT 'stock_movements',        (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.stock_movements x)
      UNION ALL SELECT 'decant_transformations', (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.decant_transformations x)
      UNION ALL SELECT 'product_combo_items',    (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.product_combo_items x)
      UNION ALL SELECT 'order_combo_deductions', (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.order_combo_deductions x)
      UNION ALL SELECT 'supplier_product_links', (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.supplier_product_links x)
      UNION ALL SELECT 'supplier_allocations',   (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.supplier_allocations x)
      UNION ALL SELECT 'profiles',               (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.profiles x)
      UNION ALL SELECT 'profile_experience_events', (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.profile_experience_events x)
      UNION ALL SELECT 'profile_xp_adjustments', (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.profile_xp_adjustments x)
      UNION ALL SELECT 'levels',                 (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.levels x)
      UNION ALL SELECT 'coupons',                (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.coupons x)
      UNION ALL SELECT 'user_coupons',           (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.user_coupons x)
      -- testing-only catalog records must come out byte-identical
      UNION ALL SELECT 'testing_only.brands',     (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.brands x
                                                   WHERE NOT EXISTS (SELECT 1 FROM cs_brand m WHERE m.test_id = x.id))
      UNION ALL SELECT 'testing_only.categories', (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.categories x
                                                   WHERE NOT EXISTS (SELECT 1 FROM cs_category m WHERE m.test_id = x.id))
      UNION ALL SELECT 'testing_only.products',   (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.products x
                                                   WHERE NOT EXISTS (SELECT 1 FROM cs_product m WHERE m.test_id = x.id))
      UNION ALL SELECT 'testing_only.variants',   (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.product_variants x
                                                   WHERE NOT EXISTS (SELECT 1 FROM cs_variant m WHERE m.test_id = x.id))
      UNION ALL SELECT 'testing_only.images',     (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.product_images x
                                                   WHERE NOT EXISTS (SELECT 1 FROM cs_image m WHERE m.test_id = x.id))
    ) g;

  -- ══════════════════════════════════════════════════════════════════════════
  -- 5. Suppress the automatic stock audit — TRANSACTION-LOCAL (is_local=true)
  -- ══════════════════════════════════════════════════════════════════════════
  PERFORM set_config('app.skip_stock_audit', '1', true);

  -- ══════════════════════════════════════════════════════════════════════════
  -- 6. Categories (gender categories are never inserted or updated)
  -- ══════════════════════════════════════════════════════════════════════════
  SELECT count(*) INTO v_exp FROM cs_category WHERE action = 'insert';
  INSERT INTO public.categories
         (id, name, slug, description, image_url, parent_id, "position", is_active, created_at, updated_at)
  SELECT m.target_id, s.name, s.slug, s.description, s.image_url, NULL,
         COALESCE(s."position", 0), COALESCE(s.is_active, true),
         COALESCE(s.created_at, now()), COALESCE(s.updated_at, now())
    FROM cs_category m
    JOIN catalog_sync.categories s ON s.id = m.prod_id
   WHERE m.action = 'insert';
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM catalog_sync.log_step(v_run, c_mode, 'categories: insert', v_exp, v_n, true);

  SELECT count(*) INTO v_exp FROM cs_category WHERE action = 'update' AND changed_fields <> '';
  UPDATE public.categories t
     SET name        = s.name,
         slug        = s.slug,
         description = s.description,
         image_url   = s.image_url,
         "position"  = COALESCE(s."position", t."position"),
         is_active   = COALESCE(s.is_active, t.is_active)
    FROM cs_category m
    JOIN catalog_sync.categories s ON s.id = m.prod_id
   WHERE m.action = 'update' AND m.changed_fields <> ''
     AND t.id = m.test_id
     AND (t.name, t.slug, t.description, t.image_url, t."position", t.is_active)
         IS DISTINCT FROM
         (s.name, s.slug, s.description, s.image_url,
          COALESCE(s."position", t."position"), COALESCE(s.is_active, t.is_active));
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM catalog_sync.log_step(v_run, c_mode, 'categories: update', v_exp, v_n, true);

  -- Parents are remapped after every category exists.
  SELECT count(*) INTO v_exp
    FROM cs_category m JOIN catalog_sync.categories s ON s.id = m.prod_id
   WHERE (m.action = 'insert' AND s.parent_id IS NOT NULL)
      OR (m.action = 'update' AND m.parent_changed);
  UPDATE public.categories t
     SET parent_id = p.target_id
    FROM cs_category m
    JOIN catalog_sync.categories s ON s.id = m.prod_id
    LEFT JOIN cs_category p        ON p.prod_id = s.parent_id
   WHERE m.action IN ('insert', 'update')
     AND t.id = m.target_id
     AND t.parent_id IS DISTINCT FROM p.target_id;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM catalog_sync.log_step(v_run, c_mode, 'categories: parent remap', v_exp, v_n, true);

  -- ══════════════════════════════════════════════════════════════════════════
  -- 7. Brands
  -- ══════════════════════════════════════════════════════════════════════════
  SELECT count(*) INTO v_exp FROM cs_brand WHERE action = 'insert';
  INSERT INTO public.brands (id, name, slug, logo_url, description, is_active, created_at, updated_at)
  SELECT m.target_id, s.name, s.slug, s.logo_url, s.description, COALESCE(s.is_active, true),
         COALESCE(s.created_at, now()), COALESCE(s.updated_at, now())
    FROM cs_brand m
    JOIN catalog_sync.brands s ON s.id = m.prod_id
   WHERE m.action = 'insert';
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM catalog_sync.log_step(v_run, c_mode, 'brands: insert', v_exp, v_n, true);

  SELECT count(*) INTO v_exp FROM cs_brand WHERE action = 'update';
  UPDATE public.brands t
     SET name        = s.name,
         slug        = s.slug,
         logo_url    = s.logo_url,
         description = s.description,
         is_active   = COALESCE(s.is_active, t.is_active)
    FROM cs_brand m
    JOIN catalog_sync.brands s ON s.id = m.prod_id
   WHERE m.action = 'update'
     AND t.id = m.test_id
     AND (t.name, t.slug, t.logo_url, t.description, t.is_active)
         IS DISTINCT FROM
         (s.name, s.slug, s.logo_url, s.description, COALESCE(s.is_active, t.is_active));
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM catalog_sync.log_step(v_run, c_mode, 'brands: update', v_exp, v_n, true);

  -- ══════════════════════════════════════════════════════════════════════════
  -- 8. Products — featured_variant_id stays NULL / untouched until step 12
  -- ══════════════════════════════════════════════════════════════════════════
  SELECT count(*) INTO v_exp FROM cs_product WHERE action = 'insert';
  INSERT INTO public.products
         (id, name, slug, brand_id, description, notes_top, notes_middle, notes_base,
          gender, concentration, featured_variant_id, is_active, created_at, updated_at,
          decant_stock_ml, is_trending)
  SELECT m.target_id, s.name, s.slug, b.target_id, s.description, s.notes_top, s.notes_middle, s.notes_base,
         s.gender, s.concentration, NULL, COALESCE(s.is_active, true),
         COALESCE(s.created_at, now()), COALESCE(s.updated_at, now()),
         COALESCE(s.decant_stock_ml, 0), COALESCE(s.is_trending, false)
    FROM cs_product m
    JOIN catalog_sync.products s ON s.id = m.prod_id
    JOIN cs_brand b              ON b.prod_id = s.brand_id
   WHERE m.action = 'insert';
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM catalog_sync.log_step(v_run, c_mode, 'products: insert', v_exp, v_n, true);

  SELECT count(*) INTO v_exp FROM cs_product WHERE action = 'update';
  UPDATE public.products t
     SET name            = s.name,
         brand_id        = b.target_id,
         description     = s.description,
         notes_top       = s.notes_top,
         notes_middle    = s.notes_middle,
         notes_base      = s.notes_base,
         gender          = s.gender,
         concentration   = s.concentration,
         is_active       = COALESCE(s.is_active, t.is_active),
         decant_stock_ml = COALESCE(s.decant_stock_ml, t.decant_stock_ml),
         is_trending     = COALESCE(s.is_trending, t.is_trending)
    FROM cs_product m
    JOIN catalog_sync.products s ON s.id = m.prod_id
    JOIN cs_brand b              ON b.prod_id = s.brand_id
   WHERE m.action = 'update'
     AND t.id = m.test_id
     AND (t.name, t.brand_id, t.description, t.notes_top, t.notes_middle, t.notes_base,
          t.gender, t.concentration, t.is_active, t.decant_stock_ml, t.is_trending)
         IS DISTINCT FROM
         (s.name, b.target_id, s.description, s.notes_top, s.notes_middle, s.notes_base,
          s.gender, s.concentration, COALESCE(s.is_active, t.is_active),
          COALESCE(s.decant_stock_ml, t.decant_stock_ml), COALESCE(s.is_trending, t.is_trending));
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM catalog_sync.log_step(v_run, c_mode, 'products: update', v_exp, v_n, true);

  -- ══════════════════════════════════════════════════════════════════════════
  -- 9. Variants (stock synced; audit suppressed; reconciled rows keep their
  --    testing UUID and only change SKU + fields)
  -- ══════════════════════════════════════════════════════════════════════════
  SELECT count(*) INTO v_exp FROM cs_variant WHERE action = 'insert';
  INSERT INTO public.product_variants
         (id, product_id, product_type, size_ml, price, offer_price, is_on_offer, stock, sku,
          is_active, "position", created_at, updated_at, is_wholesale_enabled, wholesale_price,
          min_wholesale_quantity, supplier_available, supplier_checked_at)
  SELECT m.target_id, p.target_id, s.product_type::public.product_type, s.size_ml, s.price,
         s.offer_price, COALESCE(s.is_on_offer, false), COALESCE(s.stock, 0), s.sku,
         COALESCE(s.is_active, true), COALESCE(s."position", 0),
         COALESCE(s.created_at, now()), COALESCE(s.updated_at, now()),
         COALESCE(s.is_wholesale_enabled, true), s.wholesale_price, s.min_wholesale_quantity,
         COALESCE(s.supplier_available, false), s.supplier_checked_at
    FROM cs_variant m
    JOIN catalog_sync.product_variants s ON s.id = m.prod_id
    JOIN cs_product p                    ON p.prod_id = s.product_id
   WHERE m.action = 'insert';
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM catalog_sync.log_step(v_run, c_mode, 'variants: insert', v_exp, v_n, true);

  SELECT count(*) INTO v_exp FROM cs_variant WHERE action = 'update';
  UPDATE public.product_variants t
     SET sku                    = s.sku,
         product_type           = s.product_type::public.product_type,
         size_ml                = s.size_ml,
         price                  = s.price,
         offer_price            = s.offer_price,
         is_on_offer            = COALESCE(s.is_on_offer, t.is_on_offer),
         stock                  = COALESCE(s.stock, t.stock),
         is_active              = COALESCE(s.is_active, t.is_active),
         "position"             = COALESCE(s."position", t."position"),
         is_wholesale_enabled   = COALESCE(s.is_wholesale_enabled, t.is_wholesale_enabled),
         wholesale_price        = s.wholesale_price,
         min_wholesale_quantity = s.min_wholesale_quantity,
         supplier_available     = COALESCE(s.supplier_available, t.supplier_available),
         supplier_checked_at    = s.supplier_checked_at
    FROM cs_variant m
    JOIN catalog_sync.product_variants s ON s.id = m.prod_id
   WHERE m.action = 'update'
     AND t.id = m.test_id
     AND (t.sku, t.product_type::text, t.size_ml, t.price, t.offer_price, t.is_on_offer, t.stock,
          t.is_active, t."position", t.is_wholesale_enabled, t.wholesale_price,
          t.min_wholesale_quantity, t.supplier_available, t.supplier_checked_at)
         IS DISTINCT FROM
         (s.sku, s.product_type, s.size_ml, s.price, s.offer_price,
          COALESCE(s.is_on_offer, t.is_on_offer), COALESCE(s.stock, t.stock),
          COALESCE(s.is_active, t.is_active), COALESCE(s."position", t."position"),
          COALESCE(s.is_wholesale_enabled, t.is_wholesale_enabled), s.wholesale_price,
          s.min_wholesale_quantity, COALESCE(s.supplier_available, t.supplier_available),
          s.supplier_checked_at);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM catalog_sync.log_step(v_run, c_mode, 'variants: update (incl. SKU reconciliations)', v_exp, v_n, true);

  -- ══════════════════════════════════════════════════════════════════════════
  -- 10. Images (testing images are never deleted)
  -- ══════════════════════════════════════════════════════════════════════════
  SELECT count(*) INTO v_exp FROM cs_image WHERE action = 'insert';
  INSERT INTO public.product_images (id, product_id, url, alt_text, "position", created_at, variant_id)
  SELECT m.target_id, p.target_id, s.url, s.alt_text, COALESCE(s."position", 0),
         COALESCE(s.created_at, now()), v.target_id
    FROM cs_image m
    JOIN catalog_sync.product_images s ON s.id = m.prod_id
    JOIN cs_product p                  ON p.prod_id = s.product_id
    LEFT JOIN cs_variant v             ON v.prod_id = s.variant_id
   WHERE m.action = 'insert';
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM catalog_sync.log_step(v_run, c_mode, 'images: insert', v_exp, v_n, true);

  SELECT count(*) INTO v_exp FROM cs_image WHERE action = 'update';
  UPDATE public.product_images t
     SET alt_text   = s.alt_text,
         "position" = COALESCE(s."position", t."position"),
         variant_id = v.target_id
    FROM cs_image m
    JOIN catalog_sync.product_images s ON s.id = m.prod_id
    LEFT JOIN cs_variant v             ON v.prod_id = s.variant_id
   WHERE m.action = 'update'
     AND t.id = m.test_id
     AND (t.alt_text, t."position", t.variant_id)
         IS DISTINCT FROM
         (s.alt_text, COALESCE(s."position", t."position"), v.target_id);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM catalog_sync.log_step(v_run, c_mode, 'images: update', v_exp, v_n, true);

  -- ══════════════════════════════════════════════════════════════════════════
  -- 11. Product ↔ category links (insert-only; gender links never inserted)
  -- ══════════════════════════════════════════════════════════════════════════
  SELECT count(*) INTO v_exp FROM cs_link WHERE action = 'insert';
  INSERT INTO public.product_categories (product_id, category_id)
  SELECT p.target_id, c.target_id
    FROM cs_link l
    JOIN cs_product p  ON p.prod_id = l.prod_product_id
    JOIN cs_category c ON c.prod_id = l.prod_category_id
   WHERE l.action = 'insert'
  ON CONFLICT (product_id, category_id) DO NOTHING;   -- count check below still catches any surprise
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM catalog_sync.log_step(v_run, c_mode, 'product_categories: insert', v_exp, v_n, true);

  -- ══════════════════════════════════════════════════════════════════════════
  -- 12. Featured variants — last, once every variant exists.
  --     trg_check_featured_variant re-validates "belongs to this product".
  -- ══════════════════════════════════════════════════════════════════════════
  SELECT count(*) INTO v_exp FROM cs_featured WHERE action IN ('set', 'clear');
  UPDATE public.products t
     SET featured_variant_id = v.target_id
    FROM cs_featured f
    JOIN cs_product p              ON p.prod_id = f.prod_product_id
    JOIN catalog_sync.products s   ON s.id = f.prod_product_id
    LEFT JOIN cs_variant v         ON v.prod_id = s.featured_variant_id
   WHERE f.action IN ('set', 'clear')
     AND t.id = p.target_id
     AND t.featured_variant_id IS DISTINCT FROM v.target_id;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM catalog_sync.log_step(v_run, c_mode, 'products: featured variant', v_exp, v_n, true);

  -- Writes are over: drop the audit suppression now (it would also vanish at
  -- transaction end — this just narrows its scope to the writes above).
  PERFORM set_config('app.skip_stock_audit', '', true);

  -- ══════════════════════════════════════════════════════════════════════════
  -- 13. Post-import validation — any failure rolls everything back
  -- ══════════════════════════════════════════════════════════════════════════

  -- 13.1 Nothing left to do: the same engine now sees only matches.
  SELECT concat_ws(', ',
           NULLIF('brands '     || (SELECT count(*) FROM catalog_sync.v_brand_map    WHERE action <> 'match'), 'brands 0'),
           NULLIF('categories ' || (SELECT count(*) FROM catalog_sync.v_category_map WHERE action NOT IN ('match', 'skip_gender')), 'categories 0'),
           NULLIF('products '   || (SELECT count(*) FROM catalog_sync.v_product_map  WHERE action <> 'match'), 'products 0'),
           NULLIF('variants '   || (SELECT count(*) FROM catalog_sync.v_variant_map  WHERE action <> 'match'), 'variants 0'),
           NULLIF('featured '   || (SELECT count(*) FROM catalog_sync.v_featured_map WHERE action <> 'match'), 'featured 0'),
           NULLIF('images '     || (SELECT count(*) FROM catalog_sync.v_image_map    WHERE action <> 'match'), 'images 0'),
           NULLIF('links '      || (SELECT count(*) FROM catalog_sync.v_product_category_map
                                     WHERE action NOT IN ('match', 'skip_gender')), 'links 0'))
    INTO v_txt;
  IF v_txt <> '' THEN
    RAISE EXCEPTION 'catalog_sync VALIDATION FAILED: records still differ after the writes (%). Rolled back.', v_txt;
  END IF;
  PERFORM catalog_sync.log_step(v_run, c_mode, 'validate: no pending inserts/updates', 0, 0, true);

  -- 13.2 No blocking issue appeared.
  SELECT count(*) INTO v_n FROM catalog_sync.v_issues WHERE severity = 'BLOCKING';
  PERFORM catalog_sync.log_step(v_run, c_mode, 'validate: blocking issues after write', 0, v_n, true);

  -- 13.3 Every production record resolves to exactly the testing id we planned.
  SELECT (SELECT count(*) FROM cs_brand m    JOIN catalog_sync.v_brand_map v    USING (prod_id) WHERE v.test_id IS DISTINCT FROM m.target_id)
       + (SELECT count(*) FROM cs_category m JOIN catalog_sync.v_category_map v USING (prod_id)
           WHERE m.action <> 'skip_gender' AND v.test_id IS DISTINCT FROM m.target_id)
       + (SELECT count(*) FROM cs_product m  JOIN catalog_sync.v_product_map v  USING (prod_id) WHERE v.test_id IS DISTINCT FROM m.target_id)
       + (SELECT count(*) FROM cs_variant m  JOIN catalog_sync.v_variant_map v  USING (prod_id) WHERE v.test_id IS DISTINCT FROM m.target_id)
       + (SELECT count(*) FROM cs_image m    JOIN catalog_sync.v_image_map v    USING (prod_id) WHERE v.test_id IS DISTINCT FROM m.target_id)
    INTO v_n;
  PERFORM catalog_sync.log_step(v_run, c_mode, 'validate: id mappings resolve as planned', 0, v_n, true);

  -- 13.4 Every remapped FK points at the right parent (explicit, on top of the FKs).
  SELECT (SELECT count(*) FROM cs_product m JOIN catalog_sync.products s ON s.id = m.prod_id
            JOIN cs_brand b ON b.prod_id = s.brand_id
            JOIN public.products t ON t.id = m.target_id
           WHERE t.brand_id IS DISTINCT FROM b.target_id)
       + (SELECT count(*) FROM cs_variant m JOIN catalog_sync.product_variants s ON s.id = m.prod_id
            JOIN cs_product p ON p.prod_id = s.product_id
            JOIN public.product_variants t ON t.id = m.target_id
           WHERE t.product_id IS DISTINCT FROM p.target_id)
       + (SELECT count(*) FROM cs_image m JOIN catalog_sync.product_images s ON s.id = m.prod_id
            JOIN cs_product p ON p.prod_id = s.product_id
            LEFT JOIN cs_variant v ON v.prod_id = s.variant_id
            JOIN public.product_images t ON t.id = m.target_id
           WHERE t.product_id IS DISTINCT FROM p.target_id OR t.variant_id IS DISTINCT FROM v.target_id)
       + (SELECT count(*) FROM cs_link l
            JOIN cs_product p  ON p.prod_id = l.prod_product_id
            JOIN cs_category c ON c.prod_id = l.prod_category_id
           WHERE l.action <> 'skip_gender'
             AND NOT EXISTS (SELECT 1 FROM public.product_categories x
                              WHERE x.product_id = p.target_id AND x.category_id = c.target_id))
       + (SELECT count(*) FROM public.products p
           WHERE p.featured_variant_id IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM public.product_variants v
                              WHERE v.id = p.featured_variant_id AND v.product_id = p.id))
    INTO v_n;
  PERFORM catalog_sync.log_step(v_run, c_mode, 'validate: foreign keys remapped correctly', 0, v_n, true);

  -- 13.5 Nothing deleted: every table grew by exactly the planned inserts.
  SELECT count(*) INTO v_n
    FROM cs_count c
   WHERE c.n_before + c.n_insert <> CASE c.tbl
           WHEN 'brands'             THEN (SELECT count(*) FROM public.brands)
           WHEN 'categories'         THEN (SELECT count(*) FROM public.categories)
           WHEN 'products'           THEN (SELECT count(*) FROM public.products)
           WHEN 'product_variants'   THEN (SELECT count(*) FROM public.product_variants)
           WHEN 'product_images'     THEN (SELECT count(*) FROM public.product_images)
           WHEN 'product_categories' THEN (SELECT count(*) FROM public.product_categories)
         END;
  PERFORM catalog_sync.log_step(v_run, c_mode, 'validate: row counts = before + inserted', 0, v_n, true);

  SELECT count(*) INTO v_n
    FROM cs_links_before b
   WHERE NOT EXISTS (SELECT 1 FROM public.product_categories x
                      WHERE x.product_id = b.product_id AND x.category_id = b.category_id);
  PERFORM catalog_sync.log_step(v_run, c_mode, 'validate: pre-existing category links kept', 0, v_n, true);

  -- 13.6 Business data, stock history and testing-only records are byte-identical.
  SELECT string_agg(g.tbl, ', ' ORDER BY g.tbl) INTO v_txt
    FROM cs_guard g
   WHERE g.fp IS DISTINCT FROM CASE g.tbl
     WHEN 'orders'                    THEN (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.orders x)
     WHEN 'order_items'               THEN (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.order_items x)
     WHEN 'cart_items'                THEN (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.cart_items x)
     WHEN 'stock_movements'           THEN (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.stock_movements x)
     WHEN 'decant_transformations'    THEN (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.decant_transformations x)
     WHEN 'product_combo_items'       THEN (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.product_combo_items x)
     WHEN 'order_combo_deductions'    THEN (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.order_combo_deductions x)
     WHEN 'supplier_product_links'    THEN (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.supplier_product_links x)
     WHEN 'supplier_allocations'      THEN (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.supplier_allocations x)
     WHEN 'profiles'                  THEN (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.profiles x)
     WHEN 'profile_experience_events' THEN (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.profile_experience_events x)
     WHEN 'profile_xp_adjustments'    THEN (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.profile_xp_adjustments x)
     WHEN 'levels'                    THEN (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.levels x)
     WHEN 'coupons'                   THEN (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.coupons x)
     WHEN 'user_coupons'              THEN (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.user_coupons x)
     WHEN 'testing_only.brands'       THEN (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.brands x
                                             WHERE NOT EXISTS (SELECT 1 FROM cs_brand m WHERE m.test_id = x.id)
                                               AND NOT EXISTS (SELECT 1 FROM cs_brand m WHERE m.action = 'insert' AND m.target_id = x.id))
     WHEN 'testing_only.categories'   THEN (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.categories x
                                             WHERE NOT EXISTS (SELECT 1 FROM cs_category m WHERE m.test_id = x.id)
                                               AND NOT EXISTS (SELECT 1 FROM cs_category m WHERE m.action = 'insert' AND m.target_id = x.id))
     WHEN 'testing_only.products'     THEN (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.products x
                                             WHERE NOT EXISTS (SELECT 1 FROM cs_product m WHERE m.test_id = x.id)
                                               AND NOT EXISTS (SELECT 1 FROM cs_product m WHERE m.action = 'insert' AND m.target_id = x.id))
     WHEN 'testing_only.variants'     THEN (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.product_variants x
                                             WHERE NOT EXISTS (SELECT 1 FROM cs_variant m WHERE m.test_id = x.id)
                                               AND NOT EXISTS (SELECT 1 FROM cs_variant m WHERE m.action = 'insert' AND m.target_id = x.id))
     WHEN 'testing_only.images'       THEN (SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) FROM public.product_images x
                                             WHERE NOT EXISTS (SELECT 1 FROM cs_image m WHERE m.test_id = x.id)
                                               AND NOT EXISTS (SELECT 1 FROM cs_image m WHERE m.action = 'insert' AND m.target_id = x.id))
   END;
  IF v_txt IS NOT NULL THEN
    RAISE EXCEPTION 'catalog_sync VALIDATION FAILED: protected data changed (%). Rolled back.', v_txt;
  END IF;
  PERFORM catalog_sync.log_step(v_run, c_mode, 'validate: business data + stock history + testing-only records unchanged', 0, 0, true);

  -- 13.7 The audit suppression is not active any more.
  IF COALESCE(current_setting('app.skip_stock_audit', true), '') = '1' THEN
    RAISE EXCEPTION 'catalog_sync: app.skip_stock_audit is still set — rolled back.';
  END IF;

  -- ══════════════════════════════════════════════════════════════════════════
  -- 14. Finish
  -- ══════════════════════════════════════════════════════════════════════════
  SELECT string_agg(step || ' = ' || affected, ' | ' ORDER BY seq) INTO v_txt
    FROM catalog_sync.apply_log WHERE run_id = v_run AND step NOT LIKE 'validate:%';

  IF c_mode = 'REHEARSAL' THEN
    RAISE EXCEPTION USING
      MESSAGE = 'REHEARSAL PASSED — every write and validation succeeded, then everything was rolled back on purpose. Nothing was changed.',
      DETAIL  = v_txt,
      HINT    = 'To commit, set c_mode := ''APPLY'' in 02_apply.sql and run it again.';
  END IF;
END
$apply$;

-- Shown only after a successful APPLY (a REHEARSAL ends with the error above).
SELECT seq, mode, step, expected, affected, ok, ran_at
  FROM catalog_sync.apply_log
 WHERE run_id = (SELECT run_id FROM catalog_sync.apply_log ORDER BY seq DESC LIMIT 1)
 ORDER BY seq;

-- ============================================================================
-- AFTER A SUCCESSFUL APPLY
--   1. Re-run 01_dry_run.sql → expect: SAFE TO APPLY, inserts 0, updates 0
--      (proves idempotency). Running 02_apply.sql again in APPLY mode would
--      log 0 rows for every step.
--   2. Spot-check:  SELECT count(*) FROM public.products;   -- ≥ production count
--   3. The storefront caches pages: trigger a redeploy or an admin edit (it
--      revalidates "/") if TESTING's deployed site still shows the old catalog.
--   4. Optional cleanup (staging only, no CASCADE; run on its own when done):
--        BEGIN;
--        DROP FUNCTION catalog_sync.log_step(uuid, text, text, bigint, bigint, boolean);
--        DROP VIEW catalog_sync.v_issues;  DROP VIEW catalog_sync.v_testing_only;
--        DROP VIEW catalog_sync.v_env_checks;  DROP VIEW catalog_sync.v_product_category_map;
--        DROP VIEW catalog_sync.v_image_map;  DROP VIEW catalog_sync.v_featured_map;
--        DROP VIEW catalog_sync.v_variant_map;  DROP VIEW catalog_sync.v_product_map;
--        DROP VIEW catalog_sync.v_brand_map;  DROP VIEW catalog_sync.v_category_map;
--        DROP TABLE catalog_sync.brands, catalog_sync.categories, catalog_sync.products,
--                   catalog_sync.product_categories, catalog_sync.product_variants,
--                   catalog_sync.product_images, catalog_sync.collision_ack, catalog_sync.apply_log;
--        DROP SCHEMA catalog_sync;
--        COMMIT;
-- ============================================================================
