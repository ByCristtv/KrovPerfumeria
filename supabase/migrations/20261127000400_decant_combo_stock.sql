-- ============================================================================
-- 20261127000400_decant_combo_stock.sql
-- Decant combos, step 3 of 3: selling and cancelling combo lines.
-- ----------------------------------------------------------------------------
-- HOW COMBOS HOOK IN WITHOUT TOUCHING place_order / place_admin_order
--   Both order RPCs end every line with the same branch:
--       IF product_type = 'decant' THEN decrease_decant_pool(product, ml, order)
--       ELSE                            decrease_variant_stock(variant, qty, order)
--   A 'decant_combo' line takes the ELSE branch. So the combo logic lives in
--   decrease_variant_stock, the "decrement inventory for this variant" primitive
--   they both already call:
--       decant_combo -> decrease_combo_pools: for each perfume of the combo,
--                       decrease_decant_pool(perfume, size_ml * qty, order)
--                       + one order_combo_deductions row
--       anything else -> the previous body, unchanged
--   Pricing, wholesale, coupons, shipping, order_items snapshots, XP and the
--   payment flow therefore stay exactly as they are, and the two big RPCs --
--   whose live bodies have drifted from the repo before (see the warning in
--   20260804000200) -- are not re-declared at all.
--
-- CANCELLATION
--   restore_variant_stock (called by checkout retire-and-replace, sweep,
--   deny_order_admin and the ONVO ledger) refunds combo lines from
--   order_combo_deductions -- what was actually taken -- never from the current
--   combo list. The rest of its body is the 20260728000100 version, unchanged.
--
-- PRE-FLIGHTS (the file refuses to run if they fail)
--   * 20261127000100 (grant lockdown) and 20261127000300 (tables) are applied.
--   * The LIVE bodies of decrease_variant_stock and restore_variant_stock are the
--     lineage this file extends (skip-audit flag; decant-pool refund). If one is
--     not, STOP and reconcile: compare
--       SELECT pg_get_functiondef('public.decrease_variant_stock(uuid,integer,uuid)'::regprocedure);
--       SELECT pg_get_functiondef('public.restore_variant_stock(uuid)'::regprocedure);
--     with 20260525000600 / 20260728000100 before re-running.
--
-- CONCURRENCY
--   Each pool is locked by decrease_decant_pool (FOR UPDATE on the perfume row);
--   a combo locks its perfumes in product-id order. The combo product row is
--   held FOR SHARE while its list is read, so admin_set_combo_items (FOR UPDATE
--   on that row) waits for in-flight checkouts and vice versa.
--   Known limit, unchanged from today: two concurrent orders that lock the same
--   pools in opposite LINE order can deadlock; Postgres aborts one and the
--   customer retries. Lines are ordered by place_order, which this file does
--   not touch.
--
-- Idempotent (CREATE OR REPLACE + grants). Apply after 20261127000300.
-- ============================================================================


-- ════════════════════════════════════════════════════════════════════════════
-- 0. Pre-flights
-- ════════════════════════════════════════════════════════════════════════════
DO $$
DECLARE
  v_def TEXT;
BEGIN
  IF to_regclass('public.product_combo_items') IS NULL
     OR to_regclass('public.order_combo_deductions') IS NULL THEN
    RAISE EXCEPTION 'Apply 20261127000300_decant_combo_schema.sql first.';
  END IF;

  IF to_regprocedure('public.decrease_decant_pool(uuid, numeric, uuid)') IS NULL
     OR to_regprocedure('public.increase_decant_pool(uuid, numeric, uuid, public.stock_movement_reason)') IS NULL THEN
    RAISE EXCEPTION 'decrease_decant_pool / increase_decant_pool missing: apply 20260728000100_decant_pool_repair.sql first.';
  END IF;

  -- The 0100 lockdown (which also grants the order RPCs' owner explicitly)
  -- must be in place before this file re-declares the primitive.
  IF has_function_privilege('anon', 'public.decrease_variant_stock(uuid, integer, uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Apply 20261127000100_stock_primitive_grants.sql first.';
  END IF;

  v_def := pg_get_functiondef('public.decrease_variant_stock(uuid, integer, uuid)'::regprocedure);
  IF v_def NOT LIKE '%app.skip_stock_audit%' OR v_def NOT LIKE '%order_placed%' THEN
    RAISE EXCEPTION 'Live decrease_variant_stock is not the 20260525000600 lineage; reconcile before applying (see header).';
  END IF;

  v_def := pg_get_functiondef('public.restore_variant_stock(uuid)'::regprocedure);
  IF v_def NOT LIKE '%increase_decant_pool%' OR v_def NOT LIKE '%already_restored%' THEN
    RAISE EXCEPTION 'Live restore_variant_stock is not the 20260728000100 lineage; reconcile before applying (see header).';
  END IF;
END $$;


-- ════════════════════════════════════════════════════════════════════════════
-- 1. decrease_combo_pools(variant, qty, order): take a combo line's liquid
-- ════════════════════════════════════════════════════════════════════════════
-- Internal: called only from decrease_variant_stock. Draws size_ml * qty from
-- EVERY perfume of the combo through decrease_decant_pool (the same lock, the
-- same "Insufficient decant liquid ..." error the app already maps to "no hay
-- stock suficiente", the same pool-level stock_movements row), and records
-- each draw in order_combo_deductions. Any short pool aborts the whole order.
-- A combo with no perfumes is unsellable (same error family, fail-closed).
CREATE OR REPLACE FUNCTION public.decrease_combo_pools(
  p_variant_id UUID,
  p_quantity   INT,
  p_order_id   UUID
) RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_variant RECORD;
  v_item    RECORD;
  v_ml      NUMERIC;
  v_drawn   INT := 0;
BEGIN
  IF p_quantity IS NULL OR p_quantity <= 0 THEN
    RAISE EXCEPTION 'Combo quantity must be a positive integer (got %).', p_quantity;
  END IF;
  IF p_order_id IS NULL THEN
    RAISE EXCEPTION 'order_id is required to sell a combo.';
  END IF;

  SELECT pv.id, pv.product_id, pv.product_type, pv.size_ml, pv.sku
    INTO v_variant
    FROM public.product_variants pv
   WHERE pv.id = p_variant_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Variant % does not exist.', p_variant_id;
  END IF;
  IF v_variant.product_type <> 'decant_combo' THEN
    RAISE EXCEPTION 'Variant % is not a decant combo.', v_variant.sku;
  END IF;
  IF v_variant.size_ml IS NULL OR v_variant.size_ml <= 0 THEN
    RAISE EXCEPTION 'Combo % has no valid size_ml.', v_variant.sku;
  END IF;

  -- Read the perfume list under a share lock on the combo product, so an admin
  -- edit (FOR UPDATE on the same row) cannot change it mid-checkout.
  PERFORM 1 FROM public.products WHERE id = v_variant.product_id FOR SHARE;

  FOR v_item IN
    SELECT ci.source_product_id, sp.name AS source_name, b.name AS source_brand
      FROM public.product_combo_items ci
      JOIN public.products sp ON sp.id = ci.source_product_id
      LEFT JOIN public.brands b ON b.id = sp.brand_id
     WHERE ci.combo_product_id = v_variant.product_id
     ORDER BY ci.source_product_id          -- one global lock order across combos
  LOOP
    -- EXTENSION POINT (per-perfume ml): COALESCE(ci.ml_per_unit, v_variant.size_ml).
    v_ml := v_variant.size_ml;

    PERFORM public.decrease_decant_pool(v_item.source_product_id, v_ml * p_quantity, p_order_id);

    INSERT INTO public.order_combo_deductions (
      order_id, combo_variant_id, source_product_id,
      source_name, source_brand, ml_per_unit, quantity
    ) VALUES (
      p_order_id, v_variant.id, v_item.source_product_id,
      v_item.source_name, v_item.source_brand, v_ml, p_quantity
    );

    v_drawn := v_drawn + 1;
  END LOOP;

  IF v_drawn = 0 THEN
    RAISE EXCEPTION 'Insufficient decant liquid for combo % (no perfumes configured).', v_variant.sku;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.decrease_combo_pools(UUID, INT, UUID) FROM PUBLIC, anon, authenticated;


-- ════════════════════════════════════════════════════════════════════════════
-- 2. decrease_variant_stock: dispatch combo lines, otherwise unchanged
-- ════════════════════════════════════════════════════════════════════════════
-- Body = 20260525000600 plus: (a) quantity must be positive -- the old body let
-- a negative quantity INCREASE stock; every caller already validates it, so
-- this only closes the hole -- and (b) the decant_combo dispatch.
CREATE OR REPLACE FUNCTION public.decrease_variant_stock(
  p_variant_id  UUID,
  p_quantity    INT,
  p_order_id    UUID
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_current_stock INT;
  v_product_type  public.product_type;
BEGIN
  IF p_quantity IS NULL OR p_quantity <= 0 THEN
    RAISE EXCEPTION 'Quantity must be a positive integer (got %).', p_quantity;
  END IF;

  -- Tell log_stock_change to skip the manual_adjustment auto-log for this txn.
  -- Third arg `true` = transaction-local; auto-cleared at COMMIT/ROLLBACK so
  -- it can't leak across connection-pool checkouts.
  PERFORM set_config('app.skip_stock_audit', '1', true);

  -- Lock the row to prevent race conditions.
  SELECT stock, product_type INTO v_current_stock, v_product_type
  FROM public.product_variants
  WHERE id = p_variant_id
  FOR UPDATE;

  IF v_current_stock IS NULL THEN
    RAISE EXCEPTION 'Variant % does not exist.', p_variant_id;
  END IF;

  -- ▼▼▼ DECANT COMBO: the liquid lives in the perfumes' pools, never here ▼▼▼
  IF v_product_type = 'decant_combo' THEN
    PERFORM public.decrease_combo_pools(p_variant_id, p_quantity, p_order_id);
    RETURN;
  END IF;
  -- ▲▲▲ DECANT COMBO ▲▲▲

  IF v_current_stock < p_quantity THEN
    RAISE EXCEPTION 'Insufficient stock for variant %. Available: %, requested: %.',
      p_variant_id, v_current_stock, p_quantity;
  END IF;

  UPDATE public.product_variants
     SET stock = stock - p_quantity
   WHERE id = p_variant_id;

  -- Log the movement explicitly with the semantic reason. The auto-trigger
  -- is suppressed by the skip flag set above.
  INSERT INTO public.stock_movements (
    variant_id, previous_stock, new_stock, delta, reason, reference_id, performed_by
  ) VALUES (
    p_variant_id,
    v_current_stock,
    v_current_stock - p_quantity,
    -p_quantity,
    'order_placed',
    p_order_id,
    auth.uid()
  );
END;
$$;

-- Re-assert the 20261127000100 lockdown (CREATE OR REPLACE keeps grants, but
-- this file may be applied to a project where 0100 was not).
REVOKE ALL ON FUNCTION public.decrease_variant_stock(UUID, INT, UUID) FROM PUBLIC, anon, authenticated;


-- ════════════════════════════════════════════════════════════════════════════
-- 3. restore_variant_stock: refund combo lines from the deduction snapshot
-- ════════════════════════════════════════════════════════════════════════════
-- Body = 20260728000100 STEP 7 plus the two COMBO blocks:
--   (1) before the item loop, refund every order_combo_deductions row of the
--       order, one increase_decant_pool per perfume (summed), in product-id
--       order. The existing idempotency guard covers it: those refunds write
--       'order_cancelled' movements with reference_id = the order.
--   (2) in the loop, combo lines are counted (restored if the order has
--       deductions, skipped otherwise) and NEVER reach the variant.stock branch.
CREATE OR REPLACE FUNCTION public.restore_variant_stock(
  p_order_id UUID
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order_id         UUID;
  v_already_restored BOOLEAN;
  v_item             RECORD;
  v_current_stock    INT;
  v_product_id       UUID;
  v_restored_count   INT := 0;
  v_skipped_count    INT := 0;
  v_refund           RECORD;
  v_has_combo_refund BOOLEAN := FALSE;
BEGIN
  PERFORM set_config('app.skip_stock_audit', '1', true);

  IF p_order_id IS NULL THEN
    RAISE EXCEPTION 'order_id is required';
  END IF;

  IF auth.uid() IS NOT NULL AND NOT public.is_admin() THEN
    RAISE EXCEPTION 'Insufficient privilege to restore stock for order %.', p_order_id;
  END IF;

  SELECT id INTO v_order_id
    FROM public.orders
   WHERE id = p_order_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Order % does not exist.', p_order_id;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.stock_movements
     WHERE reference_id = p_order_id
       AND reason IN ('order_cancelled', 'return')
  ) INTO v_already_restored;

  IF v_already_restored THEN
    RETURN jsonb_build_object(
      'order_id',       p_order_id,
      'restored',       false,
      'reason',         'already_restored',
      'items_restored', 0,
      'items_skipped',  0
    );
  END IF;

  -- ▼▼▼ DECANT COMBO (1): refund exactly what the order took, pool by pool ▼▼▼
  FOR v_refund IN
    SELECT source_product_id, SUM(ml_total) AS ml
      FROM public.order_combo_deductions
     WHERE order_id = p_order_id
     GROUP BY source_product_id
     ORDER BY source_product_id
  LOOP
    PERFORM public.increase_decant_pool(
      v_refund.source_product_id,
      v_refund.ml,
      p_order_id,
      'order_cancelled'
    );
    v_has_combo_refund := TRUE;
  END LOOP;
  -- ▲▲▲ DECANT COMBO (1) ▲▲▲

  FOR v_item IN
    SELECT variant_id, quantity, sku, product_name, product_type, size_ml
      FROM public.order_items
     WHERE order_id = p_order_id
  LOOP
    -- ▼▼▼ DECANT COMBO (2): already refunded above; never touch variant.stock ▼▼▼
    IF v_item.product_type = 'decant_combo' THEN
      IF v_has_combo_refund THEN
        v_restored_count := v_restored_count + 1;
      ELSE
        v_skipped_count := v_skipped_count + 1;
      END IF;
      CONTINUE;
    END IF;
    -- ▲▲▲ DECANT COMBO (2) ▲▲▲

    -- Decant lines: refund liquid to the shared pool, never to variant.stock.
    IF v_item.product_type = 'decant' THEN
      IF v_item.variant_id IS NULL
         OR v_item.size_ml IS NULL OR v_item.size_ml <= 0 THEN
        v_skipped_count := v_skipped_count + 1;
        CONTINUE;
      END IF;

      SELECT product_id INTO v_product_id
        FROM public.product_variants
       WHERE id = v_item.variant_id;

      IF NOT FOUND THEN
        v_skipped_count := v_skipped_count + 1;
        CONTINUE;
      END IF;

      PERFORM public.increase_decant_pool(
        v_product_id,
        v_item.size_ml * v_item.quantity,
        p_order_id,
        'order_cancelled'
      );

      v_restored_count := v_restored_count + 1;
      CONTINUE;
    END IF;

    -- Non-decant lines: restore variant.stock exactly as before.
    IF v_item.variant_id IS NULL THEN
      v_skipped_count := v_skipped_count + 1;
      CONTINUE;
    END IF;

    SELECT stock INTO v_current_stock
      FROM public.product_variants
     WHERE id = v_item.variant_id
       FOR UPDATE;

    IF NOT FOUND THEN
      v_skipped_count := v_skipped_count + 1;
      CONTINUE;
    END IF;

    UPDATE public.product_variants
       SET stock = stock + v_item.quantity
     WHERE id = v_item.variant_id;

    INSERT INTO public.stock_movements (
      variant_id, previous_stock, new_stock, delta, reason, reference_id, performed_by
    ) VALUES (
      v_item.variant_id,
      v_current_stock,
      v_current_stock + v_item.quantity,
      v_item.quantity,
      'order_cancelled',
      p_order_id,
      auth.uid()
    );

    v_restored_count := v_restored_count + 1;
  END LOOP;

  RETURN jsonb_build_object(
    'order_id',       p_order_id,
    'restored',       true,
    'reason',         NULL,
    'items_restored', v_restored_count,
    'items_skipped',  v_skipped_count
  );
END;
$$;

-- Same grants as 20261127000100: no anon; admins (checked inside) + service role.
REVOKE ALL ON FUNCTION public.restore_variant_stock(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.restore_variant_stock(UUID) TO authenticated, service_role;


-- ============================================================================
-- VERIFICATION (run after applying)
-- ============================================================================
-- 1. The dispatch and the refund are live:
--    SELECT pg_get_functiondef('public.decrease_variant_stock(uuid,integer,uuid)'::regprocedure)
--             LIKE '%decrease_combo_pools%' AS sells_combos,                 -- true
--           pg_get_functiondef('public.restore_variant_stock(uuid)'::regprocedure)
--             LIKE '%order_combo_deductions%' AS refunds_combos;             -- true
--
-- 2. The internal functions are not callable through the API (all false):
--    SELECT has_function_privilege('anon',          'public.decrease_combo_pools(uuid,integer,uuid)', 'EXECUTE'),
--           has_function_privilege('authenticated', 'public.decrease_combo_pools(uuid,integer,uuid)', 'EXECUTE'),
--           has_function_privilege('anon',          'public.decrease_variant_stock(uuid,integer,uuid)', 'EXECUTE'),
--           has_function_privilege('authenticated', 'public.decrease_variant_stock(uuid,integer,uuid)', 'EXECUTE');
--
-- 3. Behaviour (checkout, shortage, hidden perfume, cancellation, idempotency,
--    edit-after-order, mixed decant + combo order): run
--    supabase/tests/20261127000300_decant_combos_test.sql (BEGIN ... ROLLBACK).
--
-- 4. Regression: an ordinary bottle and an ordinary decant order on TESTING
--    still place and cancel exactly as before.
-- ============================================================================
