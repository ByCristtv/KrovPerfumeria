-- ============================================================================
-- 20261127000300_decant_combo_schema.sql
-- Decant combos, step 2 of 3: membership, order snapshot, guards, read/write RPCs.
-- ----------------------------------------------------------------------------
-- Model (docs/decant-combos/README.md §2):
--   * A combo PRODUCT lists its perfumes in product_combo_items (product level,
--     so its variants stay plain sizes: "5 ml", "10 ml", each with its own price,
--     offer and wholesale price).
--   * A combo VARIANT (product_type 'decant_combo') pours size_ml from EVERY
--     listed perfume's pool. Availability = min over perfumes of
--     floor(pool_ml / size_ml). Visibility of the perfume is irrelevant: only
--     its liquid counts (owner decision 3, 2026-11-27).
--   * order_combo_deductions records exactly what each order took from which
--     pool, so cancelling an order refunds what was taken even if the combo was
--     edited in between.
--
-- What this file does NOT do: change how orders deduct or refund. That is the
-- next migration (20261127000400). Until it is applied, a combo variant cannot
-- be bought at all: place_order sends it down the variant-stock path, which
-- finds stock 0 (enforced below) and refuses. Fail-closed by construction.
--
-- Write path: product_combo_items has NO write policies. The only writer is
-- admin_set_combo_items (SECURITY DEFINER, is_admin-gated), which validates the
-- whole list and replaces it atomically.
--
-- Idempotent (IF NOT EXISTS, guarded constraints, CREATE OR REPLACE, DROP
-- POLICY IF EXISTS). Depends on 20261127000200 -- the pre-flight refuses otherwise.
-- ============================================================================


-- ════════════════════════════════════════════════════════════════════════════
-- 0. Pre-flight: the enum value must already be committed
-- ════════════════════════════════════════════════════════════════════════════
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_enum
     WHERE enumtypid = 'public.product_type'::regtype
       AND enumlabel = 'decant_combo'
  ) THEN
    RAISE EXCEPTION 'Apply 20261127000200_decant_combo_type.sql first (and let it commit).';
  END IF;
END $$;


-- ════════════════════════════════════════════════════════════════════════════
-- 1. Variant guards: a combo never carries its own stock, never "Por encargo"
-- ════════════════════════════════════════════════════════════════════════════
-- Same rules decants already have (chk_decant_zero_stock,
-- chk_decant_not_supplier_available). The zero-stock rule is also the backstop
-- that makes every combo-unaware code path FAIL instead of inventing stock:
-- restoring a combo line into variant.stock, or bulk-restocking a combo,
-- violates this constraint and aborts the transaction.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.product_variants'::regclass
       AND conname  = 'chk_decant_combo_zero_stock'
  ) THEN
    ALTER TABLE public.product_variants
      ADD CONSTRAINT chk_decant_combo_zero_stock
      CHECK (product_type <> 'decant_combo' OR stock = 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.product_variants'::regclass
       AND conname  = 'chk_decant_combo_not_supplier_available'
  ) THEN
    ALTER TABLE public.product_variants
      ADD CONSTRAINT chk_decant_combo_not_supplier_available
      CHECK (NOT supplier_available OR product_type <> 'decant_combo');
  END IF;
END $$;


-- ════════════════════════════════════════════════════════════════════════════
-- 2. product_combo_items: which perfumes a combo pours
-- ════════════════════════════════════════════════════════════════════════════
-- source_product_id is ON DELETE RESTRICT: a perfume that a combo pours from
-- cannot disappear underneath it. The combo itself cascades its own list.
--
-- EXTENSION POINT (per-perfume ml, not needed yet): add
--   ml_per_unit NUMERIC NULL CHECK (ml_per_unit > 0)
-- and read COALESCE(ml_per_unit, variant.size_ml) in decrease_combo_pools and
-- in lib/stock.ts. order_combo_deductions already stores ml per perfume, so
-- refunds need no change.
CREATE TABLE IF NOT EXISTS public.product_combo_items (
  combo_product_id  UUID        NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  source_product_id UUID        NOT NULL REFERENCES public.products(id) ON DELETE RESTRICT,
  position          SMALLINT    NOT NULL DEFAULT 0 CHECK (position >= 0),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (combo_product_id, source_product_id),
  CONSTRAINT chk_combo_item_not_self CHECK (combo_product_id <> source_product_id)
);

CREATE INDEX IF NOT EXISTS idx_combo_items_source
  ON public.product_combo_items (source_product_id);

COMMENT ON TABLE public.product_combo_items IS
  'Perfumes a decant-combo product pours from. Written only by admin_set_combo_items; '
  'read publicly through get_combo_components (which also reaches hidden perfumes).';


-- ════════════════════════════════════════════════════════════════════════════
-- 3. order_combo_deductions: what each order actually took, per pool
-- ════════════════════════════════════════════════════════════════════════════
-- Written by decrease_combo_pools (next migration) inside place_order /
-- place_admin_order; read by restore_variant_stock to refund, and by the admin
-- order view / emails to say what to pour. Keyed by ORDER (not order_item): the
-- stock primitive the order RPCs call only knows (variant, quantity, order).
-- One row per (combo line x perfume). Immutable ledger: no FK cascades.
CREATE TABLE IF NOT EXISTS public.order_combo_deductions (
  id                UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id          UUID        NOT NULL REFERENCES public.orders(id),
  combo_variant_id  UUID        NOT NULL REFERENCES public.product_variants(id),
  source_product_id UUID        NOT NULL REFERENCES public.products(id),
  source_name       TEXT        NOT NULL,   -- snapshot, like order_items.product_name
  source_brand      TEXT,                   -- snapshot
  ml_per_unit       NUMERIC     NOT NULL CHECK (ml_per_unit > 0),
  quantity          INTEGER     NOT NULL CHECK (quantity > 0),
  ml_total          NUMERIC     GENERATED ALWAYS AS (ml_per_unit * quantity) STORED,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_combo_deductions_order
  ON public.order_combo_deductions (order_id);
CREATE INDEX IF NOT EXISTS idx_combo_deductions_source
  ON public.order_combo_deductions (source_product_id);

COMMENT ON TABLE public.order_combo_deductions IS
  'Per-order snapshot of the decant liquid a combo line took from each pool. '
  'restore_variant_stock refunds from here, never from the current combo list.';


-- ════════════════════════════════════════════════════════════════════════════
-- 4. RLS
-- ════════════════════════════════════════════════════════════════════════════
-- product_combo_items: public read (the storefront lists a combo's perfumes),
-- no write policy at all (admin_set_combo_items is the writer). Note the public
-- policy cannot help with HIDDEN perfumes: their products row is invisible to
-- anon, which is exactly why get_combo_components exists.
ALTER TABLE public.product_combo_items ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Anyone can view combo items"  ON public.product_combo_items;
DROP POLICY IF EXISTS "Admins can view combo items"  ON public.product_combo_items;

CREATE POLICY "Anyone can view combo items"
  ON public.product_combo_items FOR SELECT
  USING (TRUE);

-- order_combo_deductions: same audience as order_items (owner + admins). No
-- write policies: only SECURITY DEFINER order functions write it.
ALTER TABLE public.order_combo_deductions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own combo deductions"   ON public.order_combo_deductions;
DROP POLICY IF EXISTS "Admins can view all combo deductions"  ON public.order_combo_deductions;

CREATE POLICY "Users can view own combo deductions"
  ON public.order_combo_deductions FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.orders o
       WHERE o.id = order_combo_deductions.order_id
         AND o.user_id = auth.uid()
    )
  );

CREATE POLICY "Admins can view all combo deductions"
  ON public.order_combo_deductions FOR SELECT
  USING (public.is_admin());

-- Belt and braces: the tables are read-only to API roles at the privilege
-- level too, whatever a future policy says.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.product_combo_items    FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.order_combo_deductions FROM anon, authenticated;


-- ════════════════════════════════════════════════════════════════════════════
-- 5. get_combo_components(combo ids): the storefront's read path
-- ════════════════════════════════════════════════════════════════════════════
-- Returns each combo's perfumes WITH their pool, including perfumes hidden from
-- the catalog (products.is_active = false), which RLS hides from anon. A combo
-- stays sellable while its perfumes have liquid, whatever their visibility
-- (owner decision 3). Exposed per perfume: name, brand, slug, whether it is
-- listed (so the UI links only listed ones) and decant_stock_ml -- the same
-- fields the catalog already exposes for listed perfumes.
--
-- Only ACTIVE combos are answered for the public; admins see every combo.
-- Bounded input (500 ids) so it cannot be used as an unbounded scan.
CREATE OR REPLACE FUNCTION public.get_combo_components(
  p_combo_product_ids UUID[]
) RETURNS TABLE (
  combo_product_id  UUID,
  source_product_id UUID,
  "position"        SMALLINT,
  name              TEXT,
  brand_name        TEXT,
  slug              TEXT,
  is_listed         BOOLEAN,
  decant_stock_ml   NUMERIC
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_is_admin BOOLEAN := public.is_admin();
BEGIN
  IF p_combo_product_ids IS NULL OR cardinality(p_combo_product_ids) = 0 THEN
    RETURN;
  END IF;
  IF cardinality(p_combo_product_ids) > 500 THEN
    RAISE EXCEPTION 'get_combo_components accepts at most 500 ids (got %).',
      cardinality(p_combo_product_ids);
  END IF;

  RETURN QUERY
  SELECT ci.combo_product_id,
         ci.source_product_id,
         ci.position,
         sp.name::TEXT,
         b.name::TEXT,
         sp.slug::TEXT,
         sp.is_active,
         COALESCE(sp.decant_stock_ml, 0)::NUMERIC
    FROM public.product_combo_items ci
    JOIN public.products cp ON cp.id = ci.combo_product_id
    JOIN public.products sp ON sp.id = ci.source_product_id
    LEFT JOIN public.brands b ON b.id = sp.brand_id
   WHERE ci.combo_product_id = ANY (p_combo_product_ids)
     AND (cp.is_active OR v_is_admin)
   ORDER BY ci.combo_product_id, ci.position, sp.name;
END;
$$;

REVOKE ALL ON FUNCTION public.get_combo_components(UUID[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_combo_components(UUID[]) TO anon, authenticated, service_role;


-- ════════════════════════════════════════════════════════════════════════════
-- 6. admin_set_combo_items(combo, perfumes[]): the only writer
-- ════════════════════════════════════════════════════════════════════════════
-- Replaces a combo's whole perfume list atomically, in the given order.
-- Rules (each a clear error, nothing is silently fixed):
--   * admin only
--   * 2..12 perfumes, no duplicates, never the combo itself
--   * the combo product exists, has at least one variant, and ALL its variants
--     are 'decant_combo' (a combo product sells nothing else)
--   * no nesting: the combo is not itself a perfume of another combo, and no
--     listed perfume is a combo (has its own list or a combo variant)
-- A transaction-scoped advisory lock serialises every call, so two concurrent
-- edits cannot build a cycle the per-call checks would each miss. The FOR
-- UPDATE on the combo row also waits for in-flight checkouts of that combo
-- (decrease_combo_pools reads the list under FOR SHARE on the same row).
CREATE OR REPLACE FUNCTION public.admin_set_combo_items(
  p_combo_product_id  UUID,
  p_source_product_ids UUID[]
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count       INT;
  v_variants    INT;
  v_non_combo   INT;
  v_bad         TEXT;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Insufficient privilege: admin only.';
  END IF;

  IF p_combo_product_id IS NULL THEN
    RAISE EXCEPTION 'combo_product_id is required';
  END IF;
  IF p_source_product_ids IS NULL OR array_position(p_source_product_ids, NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'source_product_ids must be a list of product ids without empty entries';
  END IF;

  v_count := cardinality(p_source_product_ids);
  IF v_count < 2 OR v_count > 12 THEN
    RAISE EXCEPTION 'A combo needs between 2 and 12 perfumes (got %).', v_count;
  END IF;
  IF (SELECT count(DISTINCT x) FROM unnest(p_source_product_ids) AS x) <> v_count THEN
    RAISE EXCEPTION 'A perfume cannot appear twice in the same combo.';
  END IF;
  IF p_combo_product_id = ANY (p_source_product_ids) THEN
    RAISE EXCEPTION 'A combo cannot contain itself.';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('public.product_combo_items'));

  PERFORM 1 FROM public.products WHERE id = p_combo_product_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product % does not exist.', p_combo_product_id;
  END IF;

  SELECT count(*), count(*) FILTER (WHERE product_type <> 'decant_combo')
    INTO v_variants, v_non_combo
    FROM public.product_variants
   WHERE product_id = p_combo_product_id;

  IF v_variants = 0 THEN
    RAISE EXCEPTION 'Product % has no variants yet; create its "Combo de decants" variant first.',
      p_combo_product_id;
  END IF;
  IF v_non_combo > 0 THEN
    RAISE EXCEPTION 'Product % has % variant(s) that are not "Combo de decants"; a combo product sells only combo variants.',
      p_combo_product_id, v_non_combo;
  END IF;

  IF EXISTS (SELECT 1 FROM public.product_combo_items WHERE source_product_id = p_combo_product_id) THEN
    RAISE EXCEPTION 'Product % is a perfume inside another combo; combos cannot be nested.',
      p_combo_product_id;
  END IF;

  SELECT string_agg(x::TEXT, ', ') INTO v_bad
    FROM unnest(p_source_product_ids) AS x
   WHERE NOT EXISTS (SELECT 1 FROM public.products p WHERE p.id = x);
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'Unknown perfume id(s): %', v_bad;
  END IF;

  SELECT string_agg(p.name, ', ') INTO v_bad
    FROM public.products p
   WHERE p.id = ANY (p_source_product_ids)
     AND (   EXISTS (SELECT 1 FROM public.product_combo_items ci WHERE ci.combo_product_id = p.id)
          OR EXISTS (SELECT 1 FROM public.product_variants pv
                      WHERE pv.product_id = p.id AND pv.product_type = 'decant_combo'));
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'These products are combos themselves and cannot be inside a combo: %', v_bad;
  END IF;

  DELETE FROM public.product_combo_items WHERE combo_product_id = p_combo_product_id;

  INSERT INTO public.product_combo_items (combo_product_id, source_product_id, position)
  SELECT p_combo_product_id, s.id, (s.ord - 1)::SMALLINT
    FROM unnest(p_source_product_ids) WITH ORDINALITY AS s(id, ord);

  RETURN jsonb_build_object(
    'combo_product_id', p_combo_product_id,
    'items',            v_count
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_set_combo_items(UUID, UUID[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_set_combo_items(UUID, UUID[]) TO authenticated;


-- ============================================================================
-- VERIFICATION (run after applying)
-- ============================================================================
-- 1. Tables, constraints and RLS:
--    SELECT relname, relrowsecurity FROM pg_class
--     WHERE oid IN ('public.product_combo_items'::regclass, 'public.order_combo_deductions'::regclass);
--    -> both true
--    SELECT conname, convalidated FROM pg_constraint
--     WHERE conrelid = 'public.product_variants'::regclass
--       AND conname IN ('chk_decant_combo_zero_stock','chk_decant_combo_not_supplier_available');
--    -> 2 rows, convalidated true
--
-- 2. No write policies on the new tables (expect only SELECT policies):
--    SELECT tablename, policyname, cmd FROM pg_policies
--     WHERE tablename IN ('product_combo_items','order_combo_deductions');
--
-- 3. Grants: anon can read components, cannot write the list:
--    SELECT has_function_privilege('anon', 'public.get_combo_components(uuid[])', 'EXECUTE')        AS anon_read,   -- true
--           has_function_privilege('anon', 'public.admin_set_combo_items(uuid,uuid[])', 'EXECUTE')   AS anon_write;  -- false
--
-- 4. Non-admin is refused (from Studio this runs as postgres, whose auth.uid()
--    is NULL, so is_admin() is false):
--    SELECT public.admin_set_combo_items(gen_random_uuid(), ARRAY[gen_random_uuid(), gen_random_uuid()]);
--    -> ERROR: Insufficient privilege: admin only.
--
-- 5. Full behaviour: run supabase/tests/20261127000300_decant_combos_test.sql
--    AFTER 20261127000400 (it exercises checkout and cancellation too).
-- ============================================================================
