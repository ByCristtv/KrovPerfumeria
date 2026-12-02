-- ============================================================================
-- 01_dry_run.sql — catalog sync, step 3 of 4  (TESTING ONLY, READ-ONLY)
-- ============================================================================
-- One SELECT (the Supabase SQL editor only displays the last result set).
-- It only reads the catalog_sync.v_* views from 00_staging.sql (plain SELECT
-- views with no side effects, no functions with side effects) — it cannot
-- write anything, and it can be re-run as often as you like.
--
-- Columns:  sort | section | severity | status | item | testing_ref | detail
--   section   00 VERDICT … 50 FK VALIDATION (see the end of this file)
--   severity  BLOCKING (apply will refuse) · WARNING (review) · INFO
--   status    insert · update · match · reconcile · conflict · skip_gender ·
--             set/clear (featured) · testing_only · OK/FAIL (validation)
--
-- Tip: Studio's "Export → CSV" on the result gives you the full report.
-- To look at one section only, wrap it:  SELECT * FROM ( <query> ) r WHERE section LIKE '13%';
-- ============================================================================

WITH
issues AS (SELECT * FROM catalog_sync.v_issues),
verdict AS (
  SELECT count(*) FILTER (WHERE severity = 'BLOCKING') AS blocking,
         count(*) FILTER (WHERE severity = 'WARNING')  AS warnings
    FROM issues
),
fk AS (
  -- Every foreign key the apply must remap, resolved against the plan.
  SELECT 'product → brand' AS rel,
         count(*) FILTER (WHERE conflict IN ('brand_not_in_staging', 'brand_has_conflict')) AS unresolved,
         count(*) AS total
    FROM catalog_sync.v_product_map
  UNION ALL
  SELECT 'variant → product',
         count(*) FILTER (WHERE conflict IN ('product_not_in_staging', 'product_has_conflict')),
         count(*)
    FROM catalog_sync.v_variant_map
  UNION ALL
  SELECT 'product → featured variant (same product)',
         count(*) FILTER (WHERE conflict IS NOT NULL),
         count(*) FILTER (WHERE prod_featured_variant_id IS NOT NULL)
    FROM catalog_sync.v_featured_map
  UNION ALL
  SELECT 'image → product / variant',
         count(*) FILTER (WHERE conflict IS NOT NULL),
         count(*)
    FROM catalog_sync.v_image_map
  UNION ALL
  SELECT 'product_category → product / category',
         count(*) FILTER (WHERE conflict IS NOT NULL),
         count(*)
    FROM catalog_sync.v_product_category_map
  UNION ALL
  SELECT 'category → parent category',
         count(*) FILTER (WHERE conflict IN ('parent_not_in_staging', 'parent_is_gender_category')),
         count(*) FILTER (WHERE prod_parent_id IS NOT NULL)
    FROM catalog_sync.v_category_map
),
report AS (
  -- ── 00 VERDICT ────────────────────────────────────────────────────────────
  SELECT 0 AS sort, '00 VERDICT' AS section,
         CASE WHEN v.blocking > 0 THEN 'BLOCKING' ELSE 'INFO' END AS severity,
         CASE WHEN v.blocking > 0 THEN 'DO NOT APPLY' ELSE 'SAFE TO APPLY' END AS status,
         v.blocking || ' blocking issue(s), ' || v.warnings || ' warning(s)' AS item,
         NULL::text AS testing_ref,
         CASE WHEN v.blocking > 0
              THEN '02_apply.sql will refuse to run. Resolve every BLOCKING row (section 02), then re-run this dry run.'
              ELSE 'No blocking issues. Review the WARNING rows (section 03) and the planned changes, then run 02_apply.sql in REHEARSAL mode.'
         END AS detail
    FROM verdict v

  -- ── 01 SUMMARY ────────────────────────────────────────────────────────────
  UNION ALL
  SELECT 1, '01 SUMMARY', 'INFO', 'brands', NULL, NULL,
         format('insert %s · update %s · match %s · conflict %s',
                count(*) FILTER (WHERE action = 'insert'), count(*) FILTER (WHERE action = 'update'),
                count(*) FILTER (WHERE action = 'match'),  count(*) FILTER (WHERE action = 'conflict'))
    FROM catalog_sync.v_brand_map
  UNION ALL
  SELECT 1, '01 SUMMARY', 'INFO', 'categories', NULL, NULL,
         format('insert %s · update %s · match %s · conflict %s · skip_gender %s',
                count(*) FILTER (WHERE action = 'insert'), count(*) FILTER (WHERE action = 'update'),
                count(*) FILTER (WHERE action = 'match'),  count(*) FILTER (WHERE action = 'conflict'),
                count(*) FILTER (WHERE action = 'skip_gender'))
    FROM catalog_sync.v_category_map
  UNION ALL
  SELECT 1, '01 SUMMARY', 'INFO', 'products', NULL, NULL,
         format('insert %s · update %s · match %s · conflict %s',
                count(*) FILTER (WHERE action = 'insert'), count(*) FILTER (WHERE action = 'update'),
                count(*) FILTER (WHERE action = 'match'),  count(*) FILTER (WHERE action = 'conflict'))
    FROM catalog_sync.v_product_map
  UNION ALL
  SELECT 1, '01 SUMMARY', 'INFO', 'variants', NULL, NULL,
         format('insert %s · update %s (of which SKU reconciliations %s) · match %s · conflict %s',
                count(*) FILTER (WHERE action = 'insert'), count(*) FILTER (WHERE action = 'update'),
                count(*) FILTER (WHERE match_method = 'reconciled' AND action <> 'conflict'),
                count(*) FILTER (WHERE action = 'match'),  count(*) FILTER (WHERE action = 'conflict'))
    FROM catalog_sync.v_variant_map
  UNION ALL
  SELECT 1, '01 SUMMARY', 'INFO', 'featured variants', NULL, NULL,
         format('set %s · clear %s · match %s · conflict %s',
                count(*) FILTER (WHERE action = 'set'),   count(*) FILTER (WHERE action = 'clear'),
                count(*) FILTER (WHERE action = 'match'), count(*) FILTER (WHERE action = 'conflict'))
    FROM catalog_sync.v_featured_map
  UNION ALL
  SELECT 1, '01 SUMMARY', 'INFO', 'images', NULL, NULL,
         format('insert %s · update %s · match %s · conflict %s',
                count(*) FILTER (WHERE action = 'insert'), count(*) FILTER (WHERE action = 'update'),
                count(*) FILTER (WHERE action = 'match'),  count(*) FILTER (WHERE action = 'conflict'))
    FROM catalog_sync.v_image_map
  UNION ALL
  SELECT 1, '01 SUMMARY', 'INFO', 'product_categories', NULL, NULL,
         format('insert %s · match %s · skip_gender %s · conflict %s',
                count(*) FILTER (WHERE action = 'insert'), count(*) FILTER (WHERE action = 'match'),
                count(*) FILTER (WHERE action = 'skip_gender'), count(*) FILTER (WHERE action = 'conflict'))
    FROM catalog_sync.v_product_category_map
  UNION ALL
  SELECT 1, '01 SUMMARY', 'INFO', 'stock changes', NULL, NULL,
         format('variant stock changes %s · product decant_stock_ml changes %s',
                (SELECT count(*) FROM catalog_sync.v_variant_map
                  WHERE action IN ('insert', 'update') AND test_stock IS DISTINCT FROM prod_stock),
                (SELECT count(*) FROM catalog_sync.v_product_map
                  WHERE action IN ('insert', 'update') AND test_decant_stock_ml IS DISTINCT FROM prod_decant_stock_ml))
  UNION ALL
  SELECT 1, '01 SUMMARY', 'INFO', 'testing-only records (kept)', NULL, NULL,
         string_agg(entity || ' ' || n, ' · ' ORDER BY entity)
    FROM (SELECT entity, count(*) AS n FROM catalog_sync.v_testing_only GROUP BY entity) x
  UNION ALL
  SELECT 1, '01 SUMMARY', 'INFO', 'UUID mapping', NULL, NULL,
         format('matched under the SAME uuid %s · matched under a DIFFERENT uuid %s · new rows keeping the production uuid %s · new rows needing a generated uuid %s',
                count(*) FILTER (WHERE test_id = prod_id),
                count(*) FILTER (WHERE test_id IS NOT NULL AND test_id <> prod_id),
                count(*) FILTER (WHERE test_id IS NULL AND new_id IS NOT NULL),
                count(*) FILTER (WHERE test_id IS NULL AND new_id IS NULL))
    FROM (SELECT prod_id, test_id, new_id FROM catalog_sync.v_brand_map
          UNION ALL SELECT prod_id, test_id, new_id FROM catalog_sync.v_category_map WHERE action <> 'skip_gender'
          UNION ALL SELECT prod_id, test_id, new_id FROM catalog_sync.v_product_map
          UNION ALL SELECT prod_id, test_id, new_id FROM catalog_sync.v_variant_map
          UNION ALL SELECT prod_id, test_id, new_id FROM catalog_sync.v_image_map) u

  -- ── 02 BLOCKING / 03 WARNINGS ─────────────────────────────────────────────
  UNION ALL
  SELECT CASE severity WHEN 'BLOCKING' THEN 2 WHEN 'WARNING' THEN 3 ELSE 4 END,
         CASE severity WHEN 'BLOCKING' THEN '02 BLOCKING' WHEN 'WARNING' THEN '03 WARNINGS' ELSE '04 NOTES' END,
         severity, code, entity || ': ' || COALESCE(key, '—'), test_key,
         COALESCE(detail, '') || CASE WHEN prod_key IS NOT NULL THEN ' [production id ' || prod_key || ']' ELSE '' END
    FROM issues

  -- ── 10 BRANDS ─────────────────────────────────────────────────────────────
  UNION ALL
  SELECT 10, '10 BRANDS', CASE action WHEN 'conflict' THEN 'BLOCKING' ELSE 'INFO' END, action,
         prod_slug || ' (' || prod_name || ')', test_id::text,
         CASE action
           WHEN 'insert'   THEN 'new brand, uuid ' || COALESCE(new_id::text, '<generated>')
           WHEN 'update'   THEN 'matched by ' || match_method || '; changes: ' || changed_fields
           WHEN 'match'    THEN 'matched by ' || match_method || '; identical'
           ELSE 'conflict: ' || conflict END
         || CASE WHEN test_id IS NOT NULL AND test_id <> prod_id
                 THEN ' · mapped production ' || prod_id || ' → testing ' || test_id ELSE '' END
    FROM catalog_sync.v_brand_map

  -- ── 11 CATEGORIES ─────────────────────────────────────────────────────────
  UNION ALL
  SELECT 11, '11 CATEGORIES', CASE action WHEN 'conflict' THEN 'BLOCKING' ELSE 'INFO' END, action,
         prod_slug || ' (' || prod_name || ')', test_id::text,
         CASE action
           WHEN 'skip_gender' THEN 'gender category — never inserted/updated/linked'
                                   || CASE WHEN test_id IS NULL THEN ' (absent in testing)' ELSE ' (exists in testing)' END
           WHEN 'insert'      THEN 'new category, uuid ' || COALESCE(new_id::text, '<generated>')
           WHEN 'update'      THEN 'matched by ' || match_method || '; changes: '
                                   || concat_ws(', ', NULLIF(changed_fields, ''), CASE WHEN parent_changed THEN 'parent_id' END)
           WHEN 'match'       THEN 'matched by ' || match_method || '; identical'
           ELSE 'conflict: ' || conflict END
         || CASE WHEN test_id IS NOT NULL AND test_id <> prod_id
                 THEN ' · mapped production ' || prod_id || ' → testing ' || test_id ELSE '' END
    FROM catalog_sync.v_category_map

  -- ── 12 PRODUCTS ───────────────────────────────────────────────────────────
  UNION ALL
  SELECT 12, '12 PRODUCTS', CASE action WHEN 'conflict' THEN 'BLOCKING' ELSE 'INFO' END, action,
         prod_slug || ' (' || prod_name || ')', test_id::text,
         CASE action
           WHEN 'insert' THEN 'new product, uuid ' || COALESCE(new_id::text, '<generated>')
           WHEN 'update' THEN 'matched by slug; changes: ' || changed_fields
           WHEN 'match'  THEN 'matched by slug; identical'
           ELSE 'conflict: ' || conflict END
         || CASE WHEN test_id IS NOT NULL AND test_id <> prod_id
                 THEN ' · mapped production ' || prod_id || ' → testing ' || test_id ELSE '' END
    FROM catalog_sync.v_product_map

  -- ── 13 VARIANTS (SKU reconciliations are listed with full context) ────────
  UNION ALL
  SELECT 13, '13 VARIANTS',
         CASE WHEN action = 'conflict' THEN 'BLOCKING'
              WHEN match_method = 'reconciled' THEN 'WARNING' ELSE 'INFO' END,
         CASE WHEN action <> 'conflict' AND match_method = 'reconciled' THEN 'reconcile' ELSE action END,
         COALESCE(prod_sku, '<no sku>') || ' (' || COALESCE(product_slug, '?') || ', '
         || COALESCE(prod_type, '?') || ' ' || COALESCE(prod_size::text, '?') || ' ml)',
         COALESCE(test_id, candidate_id)::text,
         CASE
           WHEN action <> 'conflict' AND match_method = 'reconciled'
             THEN 'SKU RECONCILIATION: testing sku "' || test_sku || '" → production sku "' || prod_sku
                  || '"; product ' || product_slug || '; ' || prod_type || ' ' || prod_size || ' ml; '
                  || 'testing uuid kept; business references: ' || business_refs
                  || CASE WHEN changed_fields <> '' THEN '; changes: ' || changed_fields ELSE '' END
           WHEN action = 'insert' THEN 'new variant, uuid ' || COALESCE(new_id::text, '<generated>')
                                       || ', stock ' || prod_stock
           WHEN action = 'update' THEN 'matched by sku; changes: ' || changed_fields
                                       || '; business references: ' || business_refs
           WHEN action = 'match'  THEN 'matched by sku; identical'
           ELSE 'conflict: ' || conflict || ' (testing sku: ' || COALESCE(test_sku, '—')
                || ', reconciliation candidates: ' || n_candidates || ')' END
         || CASE WHEN test_id IS NOT NULL AND test_id <> prod_id
                 THEN ' · mapped production ' || prod_id || ' → testing ' || test_id ELSE '' END
    FROM catalog_sync.v_variant_map

  -- ── 14 FEATURED VARIANTS (assigned last) ──────────────────────────────────
  UNION ALL
  SELECT 14, '14 FEATURED VARIANTS', CASE action WHEN 'conflict' THEN 'BLOCKING' ELSE 'INFO' END, action,
         prod_slug, product_test_id::text,
         'production featured: ' || COALESCE(prod_featured_variant_id::text, '—')
         || ' → testing target: ' || COALESCE(featured_test_variant_id::text,
                                              CASE WHEN prod_featured_variant_id IS NULL THEN '—' ELSE '<variant being inserted>' END)
         || ' (current testing value: ' || COALESCE(test_featured_variant_id::text, '—') || ')'
         || COALESCE(' · ' || conflict, '')
    FROM catalog_sync.v_featured_map
   WHERE action <> 'match'

  -- ── 15 IMAGES ─────────────────────────────────────────────────────────────
  UNION ALL
  SELECT 15, '15 IMAGES', CASE action WHEN 'conflict' THEN 'BLOCKING' ELSE 'INFO' END, action,
         COALESCE(prod_slug, '?') || ' :: ' || COALESCE(url, '?'), test_id::text,
         CASE action
           WHEN 'insert' THEN 'new image, uuid ' || COALESCE(new_id::text, '<generated>')
           WHEN 'update' THEN 'matched by product+url; changes: ' || changed_fields
           WHEN 'match'  THEN 'matched by product+url; identical'
           ELSE 'conflict: ' || conflict END
    FROM catalog_sync.v_image_map

  -- ── 16 PRODUCT ↔ CATEGORY ─────────────────────────────────────────────────
  UNION ALL
  SELECT 16, '16 PRODUCT_CATEGORIES', CASE action WHEN 'conflict' THEN 'BLOCKING' ELSE 'INFO' END, action,
         COALESCE(product_slug, '?') || ' → ' || COALESCE(category_slug, '?'), NULL,
         CASE action
           WHEN 'insert'      THEN 'link will be added (testing links are never removed)'
           WHEN 'match'       THEN 'already linked'
           WHEN 'skip_gender' THEN 'gender category link — skipped (gender lives in products.gender)'
           ELSE 'conflict: ' || conflict END
    FROM catalog_sync.v_product_category_map

  -- ── 20 STOCK (testing value → production value) ──────────────────────────
  UNION ALL
  SELECT 20, '20 STOCK', 'INFO', 'variant stock',
         prod_sku || ' (' || COALESCE(product_slug, '?') || ')', test_id::text,
         'stock: ' || COALESCE(test_stock::text, '— (new)') || ' → ' || prod_stock
         || ' · no stock_movements row will be written (audit suppressed for the sync transaction)'
    FROM catalog_sync.v_variant_map
   WHERE action IN ('insert', 'update') AND test_stock IS DISTINCT FROM prod_stock
  UNION ALL
  SELECT 20, '20 STOCK', 'INFO', 'product decant_stock_ml',
         prod_slug, test_id::text,
         'decant_stock_ml: ' || COALESCE(test_decant_stock_ml::text, '— (new)') || ' → ' || prod_decant_stock_ml
    FROM catalog_sync.v_product_map
   WHERE action IN ('insert', 'update') AND test_decant_stock_ml IS DISTINCT FROM prod_decant_stock_ml

  -- ── 30 TESTING-ONLY (kept, never deleted) ────────────────────────────────
  UNION ALL
  SELECT 30, '30 TESTING-ONLY', CASE WHEN on_synced_product THEN 'WARNING' ELSE 'INFO' END, 'testing_only',
         entity || ': ' || key, test_id::text,
         detail || CASE WHEN refs > 0 THEN ' · referenced by business data — cannot be safely deleted' ELSE '' END
    FROM catalog_sync.v_testing_only

  -- ── 40 UUID COLLISIONS ────────────────────────────────────────────────────
  UNION ALL
  SELECT 40, '40 UUID', CASE WHEN acked THEN 'INFO' ELSE 'BLOCKING' END,
         CASE WHEN acked THEN 'collision_acknowledged' ELSE 'collision' END,
         entity || ': ' || key, prod_id::text,
         'production uuid ' || prod_id || ' is already used in testing by a DIFFERENT record'
         || CASE WHEN test_id IS NULL THEN ' (production record has no natural-key match → would be inserted)'
                 ELSE ' (production record matches testing ' || test_id || ' by natural key)' END
    FROM (SELECT 'brand' AS entity, prod_id, prod_slug AS key, test_id, id_in_testing, acked FROM catalog_sync.v_brand_map
          UNION ALL SELECT 'category', prod_id, prod_slug, test_id, id_in_testing, acked FROM catalog_sync.v_category_map WHERE action <> 'skip_gender'
          UNION ALL SELECT 'product', prod_id, prod_slug, test_id, id_in_testing, acked FROM catalog_sync.v_product_map
          UNION ALL SELECT 'variant', prod_id, prod_sku, test_id, id_in_testing, acked FROM catalog_sync.v_variant_map) c
   WHERE id_in_testing AND test_id IS DISTINCT FROM prod_id

  -- ── 50 FK VALIDATION ──────────────────────────────────────────────────────
  UNION ALL
  SELECT 50, '50 FK VALIDATION', CASE WHEN unresolved > 0 THEN 'BLOCKING' ELSE 'INFO' END,
         CASE WHEN unresolved > 0 THEN 'FAIL' ELSE 'OK' END,
         rel, NULL, unresolved || ' unresolved of ' || total
    FROM fk
)
SELECT sort, section, severity, status, item, testing_ref, detail
  FROM report
 ORDER BY sort,
          CASE severity WHEN 'BLOCKING' THEN 0 WHEN 'WARNING' THEN 1 ELSE 2 END,
          CASE status WHEN 'conflict' THEN 0 WHEN 'reconcile' THEN 1 WHEN 'insert' THEN 2
                      WHEN 'update' THEN 3 WHEN 'set' THEN 3 WHEN 'clear' THEN 3 ELSE 4 END,
          item;

-- ============================================================================
-- Sections:
--   00 VERDICT            SAFE TO APPLY / DO NOT APPLY
--   01 SUMMARY            counts per entity and action
--   02 BLOCKING           must be resolved before 02_apply.sql will run
--   03 WARNINGS           review; do not block
--   04 NOTES              informational (gender links skipped, acknowledged collisions)
--   10–16                 per-record plan for brands, categories, products,
--                         variants (incl. SKU reconciliations), featured
--                         variants, images, product↔category links
--   20 STOCK              stock / decant_stock_ml changes (testing → production)
--   30 TESTING-ONLY       testing records the sync keeps untouched
--   40 UUID               production UUIDs already used by a different testing record
--   50 FK VALIDATION      every remapped foreign key, OK/FAIL
-- ============================================================================
