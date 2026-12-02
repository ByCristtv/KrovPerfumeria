-- ============================================================================
-- 20261130000300_supplier_allocations.sql
-- Supplier inventory integration, step 3 of 4: selling supplier-backed units.
-- ----------------------------------------------------------------------------
-- THE INVARIANT THIS FILE EXISTS FOR
--   A unit sold from SUPPLIER stock must never become KROV physical stock -
--   not on cancellation, not on a failed or abandoned payment, not on a
--   checkout edit, not on a duplicate webhook.
--
--   Before this file, restore_variant_stock added order_items.quantity back to
--   product_variants.stock for every bottle line. With supplier-backed lines
--   that would create phantom bottles. Now every line records WHERE its units
--   came from, at the moment they were taken:
--
--     order_items.supplier_quantity   units reserved from the supplier
--     order_items.physical_quantity   GENERATED = quantity - supplier_quantity
--
--   and restore_variant_stock gives back ONLY physical_quantity, while the
--   supplier units release their allocation. The split is written by
--   place_order in the same transaction that takes the units, and a trigger
--   makes it immutable afterwards.
--
-- WHAT THIS ADDS
--   order_items.supplier_quantity / physical_quantity (+ CHECKs, guard trigger)
--   supplier_allocations             the reservation ledger
--                                    reserved -> confirmed (order paid)
--                                             -> fulfilled (admin bought it
--                                                from the supplier)
--                                    reserved/confirmed -> released (order
--                                                denied, payment refunded)
--                                    fulfilled -> cancelled (order denied
--                                                AFTER the supplier purchase:
--                                                needs a human; never stock)
--   supplier_variant_offer(variant, price)   THE sellable-units rule (internal)
--   get_supplier_offers(variant_ids)         public read: capped sellable units
--                                            only - never the supplier's
--                                            quantity, cost or identifiers
--   reserve_supplier_units(...)              internal, called by place_order
--   release_supplier_allocations(order, why) internal, idempotent
--   trg_orders_supplier_allocations          confirm on paid, release on
--                                            denied / refunded (safety net)
--   place_order          RE-DECLARED: physical first, then supplier
--   restore_variant_stock RE-DECLARED: physical only + release allocations
--
-- SELLABLE SUPPLIER UNITS (supplier_variant_offer)
--   0 unless: the variant is an active bottle/set with a CONFIRMED, enabled
--   mapping; the supplier is enabled, purchasing on, not in shadow mode; the
--   last applied snapshot was fetched within max_snapshot_age_minutes; the
--   product is listed in it; and the margin rule (if configured) holds. Then
--     units = max(0, reported_qty - active allocations - safety_buffer_units)
--     sellable = min(units, min(link.max_units, supplier.max_units_per_product))
--   "Active allocations" = reserved + confirmed + any allocation the admin
--   marked fulfilled AFTER the last snapshot was fetched (the supplier's
--   quantity cannot reflect that purchase yet).
--
-- CONCURRENCY
--   reserve_supplier_units takes the supplier's advisory lock (also taken by
--   apply_supplier_snapshot) before it re-computes the offer, so two checkouts
--   cannot both reserve the last unit and a snapshot cannot change the
--   quantity mid-reservation. Release paths take no lock: releasing only ever
--   makes more units sellable, so it cannot oversell.
--
-- WHAT THIS DOES NOT CHANGE
--   place_admin_order keeps selling from physical stock only (an admin order
--   of a bottle without stock still fails as before). decrease_variant_stock,
--   decrease_decant_pool, the combo path, pricing, wholesale, coupons, XP and
--   shipping are untouched; the place_order body below is 20260804000200 plus
--   the blocks marked SUPPLIER (S).
--
-- PRE-FLIGHTS
--   The file refuses to run unless the LIVE place_order / restore_variant_stock
--   are the lineage it extends. If a pre-flight fails, STOP and compare
--     SELECT pg_get_functiondef('public.place_order(jsonb)'::regprocedure);
--     SELECT pg_get_functiondef('public.restore_variant_stock(uuid)'::regprocedure);
--   with 20260804000200 / 20261127000400 before going any further.
--
-- DEPLOY ORDER: database first (this file is backward compatible with the
-- current app: no supplier is purchasable until an admin enables it), code
-- second. Idempotent. Apply after 20261130000200.
-- ============================================================================


-- ════════════════════════════════════════════════════════════════════════════
-- 0. Pre-flights
-- ════════════════════════════════════════════════════════════════════════════
DO $$
DECLARE
  v_def TEXT;
BEGIN
  IF to_regprocedure('public.apply_supplier_snapshot(uuid, jsonb, jsonb)') IS NULL THEN
    RAISE EXCEPTION 'Apply 20261130000200_supplier_sync_rpcs.sql first.';
  END IF;
  IF to_regprocedure('public.decrease_combo_pools(uuid, integer, uuid)') IS NULL THEN
    RAISE EXCEPTION 'Apply 20261127000400_decant_combo_stock.sql first.';
  END IF;

  v_def := pg_get_functiondef('public.place_order(jsonb)'::regprocedure);
  IF v_def NOT LIKE '%SUPPLIER (S)%' THEN
    IF v_def NOT LIKE '%decrease_decant_pool%'
       OR v_def NOT LIKE '%was_wholesale_price%'
       OR v_def NOT LIKE '%calculate_shipping_cost%'
       OR v_def NOT LIKE '%DELETE FROM public.cart_items%' THEN
      RAISE EXCEPTION 'Live place_order is not the 20260804000200 lineage; reconcile before applying (see header).';
    END IF;
    IF v_def ILIKE '%coupon%' OR v_def ILIKE '%local_delivery%' OR v_def ILIKE '%supplier%' THEN
      RAISE EXCEPTION 'Live place_order contains changes this file does not know about; reconcile before applying (see header).';
    END IF;
  END IF;

  v_def := pg_get_functiondef('public.restore_variant_stock(uuid)'::regprocedure);
  IF v_def NOT LIKE '%SUPPLIER (S)%'
     AND (v_def NOT LIKE '%order_combo_deductions%' OR v_def NOT LIKE '%already_restored%') THEN
    RAISE EXCEPTION 'Live restore_variant_stock is not the 20261127000400 lineage; reconcile before applying (see header).';
  END IF;
END $$;


-- ════════════════════════════════════════════════════════════════════════════
-- 1. order_items: where each line's units came from
-- ════════════════════════════════════════════════════════════════════════════
ALTER TABLE public.order_items
  ADD COLUMN IF NOT EXISTS supplier_quantity INT NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'order_items'
       AND column_name = 'physical_quantity'
  ) THEN
    -- Generated, so the two halves can never disagree with quantity. Existing
    -- rows get physical_quantity = quantity: exactly what they took.
    ALTER TABLE public.order_items
      ADD COLUMN physical_quantity INT GENERATED ALWAYS AS (quantity - supplier_quantity) STORED;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_order_items_supplier_quantity') THEN
    ALTER TABLE public.order_items ADD CONSTRAINT chk_order_items_supplier_quantity CHECK (
          supplier_quantity >= 0
      AND supplier_quantity <= quantity
      AND (supplier_quantity = 0 OR product_type::text IN ('full_size', 'set'))
    );
  END IF;
END $$;

-- The split is a historical fact about the reservation. Nothing in the app
-- edits order items, and an edit would desynchronise the allocation ledger, so
-- the database refuses it.
CREATE OR REPLACE FUNCTION public.tg_order_items_supplier_split_immutable()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.supplier_quantity IS DISTINCT FROM OLD.supplier_quantity
     OR (OLD.supplier_quantity > 0 AND NEW.quantity IS DISTINCT FROM OLD.quantity) THEN
    RAISE EXCEPTION 'order_items: the physical/supplier split of a line cannot be changed after it is placed';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_order_items_supplier_split_immutable ON public.order_items;
CREATE TRIGGER trg_order_items_supplier_split_immutable
  BEFORE UPDATE OF quantity, supplier_quantity ON public.order_items
  FOR EACH ROW EXECUTE FUNCTION public.tg_order_items_supplier_split_immutable();


-- ════════════════════════════════════════════════════════════════════════════
-- 2. supplier_allocations (the reservation ledger)
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.supplier_allocations (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  supplier_id          UUID NOT NULL REFERENCES public.suppliers(id) ON DELETE RESTRICT,
  supplier_product_id  UUID NOT NULL REFERENCES public.supplier_products(id) ON DELETE RESTRICT,
  link_id              UUID NULL REFERENCES public.supplier_product_links(id) ON DELETE SET NULL,
  variant_id           UUID NULL REFERENCES public.product_variants(id) ON DELETE SET NULL,
  order_id             UUID NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  order_item_id        UUID NOT NULL REFERENCES public.order_items(id) ON DELETE CASCADE,
  quantity             INT NOT NULL,
  unit_price           NUMERIC(12,2) NULL,
  cost_price_snapshot  NUMERIC(12,2) NULL,
  status               TEXT NOT NULL DEFAULT 'reserved',
  reserved_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmed_at         TIMESTAMPTZ NULL,
  fulfilled_at         TIMESTAMPTZ NULL,
  fulfilled_by         UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  released_at          TIMESTAMPTZ NULL,
  cancelled_at         TIMESTAMPTZ NULL,
  release_reason       TEXT NULL,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- One allocation per order line: a line can never be reserved twice.
  CONSTRAINT uq_supplier_allocations_order_item UNIQUE (order_item_id)
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_supplier_allocations_values') THEN
    ALTER TABLE public.supplier_allocations ADD CONSTRAINT chk_supplier_allocations_values CHECK (
          quantity > 0
      AND status IN ('reserved', 'confirmed', 'fulfilled', 'released', 'cancelled')
      AND (status <> 'fulfilled' OR fulfilled_at IS NOT NULL)
      AND (status <> 'released'  OR released_at  IS NOT NULL)
      AND (status <> 'cancelled' OR (cancelled_at IS NOT NULL AND fulfilled_at IS NOT NULL))
      AND (release_reason IS NULL OR char_length(release_reason) <= 120)
    );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_supplier_allocations_product_active
  ON public.supplier_allocations (supplier_product_id)
  WHERE status IN ('reserved', 'confirmed', 'fulfilled', 'cancelled');
CREATE INDEX IF NOT EXISTS idx_supplier_allocations_order
  ON public.supplier_allocations (order_id);
CREATE INDEX IF NOT EXISTS idx_supplier_allocations_recent
  ON public.supplier_allocations (reserved_at DESC);

ALTER TABLE public.supplier_allocations ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Admins read supplier allocations" ON public.supplier_allocations;
CREATE POLICY "Admins read supplier allocations" ON public.supplier_allocations
  FOR SELECT TO authenticated USING (public.is_admin());

REVOKE ALL ON public.supplier_allocations FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.supplier_allocations TO authenticated, service_role;


-- ════════════════════════════════════════════════════════════════════════════
-- 3. supplier_variant_offer: the ONE rule for sellable supplier units
-- ════════════════════════════════════════════════════════════════════════════
-- Internal (no API grant). p_unit_price: the price this sale would be charged
-- (place_order passes the effective price, wholesale included); NULL = the
-- variant's published retail price, which is what the storefront shows.
CREATE OR REPLACE FUNCTION public.supplier_variant_offer(
  p_variant_id UUID,
  p_unit_price NUMERIC DEFAULT NULL
) RETURNS TABLE (
  supplier_id          UUID,
  supplier_product_id  UUID,
  link_id              UUID,
  sellable_units       INT,
  reason               TEXT,
  cost_price           NUMERIC,
  delivery_note        TEXT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v          RECORD;
  l          public.supplier_product_links%ROWTYPE;
  sp         public.supplier_products%ROWTYPE;
  s          public.suppliers%ROWTYPE;
  v_reason   TEXT;
  v_price    NUMERIC;
  v_reserved INT;
  v_units    INT := 0;
BEGIN
  SELECT pv.product_type, pv.is_active, pv.price, pv.offer_price, pv.is_on_offer
    INTO v
    FROM public.product_variants pv
   WHERE pv.id = p_variant_id;
  IF NOT FOUND THEN
    RETURN QUERY SELECT NULL::uuid, NULL::uuid, NULL::uuid, 0, 'no_variant'::text, NULL::numeric, NULL::text;
    RETURN;
  END IF;

  SELECT * INTO l
    FROM public.supplier_product_links
   WHERE variant_id = p_variant_id AND removed_at IS NULL;
  IF NOT FOUND THEN
    RETURN QUERY SELECT NULL::uuid, NULL::uuid, NULL::uuid, 0, 'no_link'::text, NULL::numeric, NULL::text;
    RETURN;
  END IF;

  SELECT * INTO sp FROM public.supplier_products WHERE id = l.supplier_product_id;
  SELECT * INTO s  FROM public.suppliers         WHERE id = sp.supplier_id;

  v_reason := CASE
    WHEN v.product_type::text NOT IN ('full_size', 'set')        THEN 'not_bottle'
    WHEN NOT v.is_active                                          THEN 'variant_inactive'
    WHEN NOT l.selling_enabled                                    THEN 'link_disabled'
    WHEN NOT s.is_enabled                                         THEN 'supplier_disabled'
    WHEN s.shadow_mode                                            THEN 'shadow_mode'
    WHEN NOT s.purchasing_enabled                                 THEN 'purchasing_disabled'
    WHEN s.last_success_fetched_at IS NULL                        THEN 'never_synced'
    WHEN s.last_success_fetched_at
         < now() - make_interval(mins => s.max_snapshot_age_minutes) THEN 'stale'
    WHEN NOT sp.is_listed                                         THEN 'not_listed'
    ELSE NULL
  END;

  -- Margin protection, only when the owner configured it. Unknown cost with
  -- the rule on = not sellable: never sell blind.
  IF v_reason IS NULL AND s.min_margin_pct IS NOT NULL THEN
    v_price := COALESCE(
      p_unit_price,
      CASE WHEN v.is_on_offer AND v.offer_price IS NOT NULL THEN v.offer_price ELSE v.price END
    );
    IF sp.cost_price IS NULL OR sp.cost_price <= 0 THEN
      v_reason := 'cost_unknown';
    ELSIF v_price IS NULL OR v_price < sp.cost_price * (1 + s.min_margin_pct / 100.0) THEN
      v_reason := 'margin';
    END IF;
  END IF;

  IF v_reason IS NULL THEN
    SELECT COALESCE(SUM(a.quantity), 0)::int
      INTO v_reserved
      FROM public.supplier_allocations a
     WHERE a.supplier_product_id = sp.id
       AND (a.status IN ('reserved', 'confirmed')
            OR (a.fulfilled_at IS NOT NULL AND a.fulfilled_at > s.last_success_fetched_at));

    v_units := GREATEST(0, sp.reported_qty - v_reserved - s.safety_buffer_units);
    v_units := LEAST(v_units, LEAST(COALESCE(l.max_units, s.max_units_per_product), s.max_units_per_product));
    IF v_units <= 0 THEN
      v_units  := 0;
      v_reason := 'no_units';
    END IF;
  END IF;

  RETURN QUERY SELECT s.id, sp.id, l.id,
                      CASE WHEN v_reason IS NULL THEN v_units ELSE 0 END,
                      v_reason, sp.cost_price, s.delivery_note;
END;
$$;


-- ════════════════════════════════════════════════════════════════════════════
-- 4. get_supplier_offers: what the storefront may know
-- ════════════════════════════════════════════════════════════════════════════
-- Only variants with sellable supplier units come back, and only the capped
-- number (<= max_units_per_product) plus the configured delivery note. No
-- supplier identifier, reported quantity, cost or reason ever leaves here.
-- DROP first: 20261201000100 widens the result, and CREATE OR REPLACE cannot
-- change a return type, so re-running this file after it must not fail.
DROP FUNCTION IF EXISTS public.get_supplier_offers(UUID[]);
CREATE FUNCTION public.get_supplier_offers(p_variant_ids UUID[])
RETURNS TABLE (variant_id UUID, sellable_units INT, delivery_note TEXT)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_variant_ids IS NULL OR cardinality(p_variant_ids) = 0 THEN
    RETURN;
  END IF;
  IF cardinality(p_variant_ids) > 500 THEN
    RAISE EXCEPTION 'get_supplier_offers: at most 500 variant ids per call';
  END IF;

  RETURN QUERY
    SELECT ids.id, o.sellable_units, o.delivery_note
      FROM (SELECT DISTINCT unnest(p_variant_ids) AS id) ids
      JOIN public.supplier_product_links l
        ON l.variant_id = ids.id AND l.removed_at IS NULL
     CROSS JOIN LATERAL public.supplier_variant_offer(ids.id, NULL) o
     WHERE o.sellable_units > 0;
END;
$$;


-- ════════════════════════════════════════════════════════════════════════════
-- 5. reserve_supplier_units (internal; place_order only)
-- ════════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION public.reserve_supplier_units(
  p_variant_id    UUID,
  p_quantity      INT,
  p_order_id      UUID,
  p_order_item_id UUID,
  p_unit_price    NUMERIC
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_supplier UUID;
  o          RECORD;
  v_id       UUID;
BEGIN
  IF p_quantity IS NULL OR p_quantity <= 0 THEN
    RAISE EXCEPTION 'reserve_supplier_units: quantity must be a positive integer (got %)', p_quantity;
  END IF;
  IF p_order_id IS NULL OR p_order_item_id IS NULL THEN
    RAISE EXCEPTION 'reserve_supplier_units: order and order item are required';
  END IF;

  SELECT supplier_id INTO v_supplier
    FROM public.supplier_product_links
   WHERE variant_id = p_variant_id AND removed_at IS NULL;
  IF NOT FOUND THEN
    -- Same wording as decrease_variant_stock, so the app maps it to the same
    -- recoverable "no hay stock suficiente" message.
    RAISE EXCEPTION 'Insufficient stock for variant %. No supplier stock is available.', p_variant_id;
  END IF;

  -- Serialise every reservation (and snapshot) of this supplier, then decide
  -- on what is committed NOW.
  PERFORM pg_advisory_xact_lock(public.supplier_lock_key(v_supplier));

  SELECT * INTO o FROM public.supplier_variant_offer(p_variant_id, p_unit_price);
  IF o.sellable_units IS NULL OR o.sellable_units < p_quantity THEN
    RAISE EXCEPTION 'Insufficient stock for variant %. Supplier stock unavailable (%).',
      p_variant_id, COALESCE(o.reason, 'not_enough_units');
  END IF;

  INSERT INTO public.supplier_allocations (
    supplier_id, supplier_product_id, link_id, variant_id, order_id, order_item_id,
    quantity, unit_price, cost_price_snapshot, status
  ) VALUES (
    o.supplier_id, o.supplier_product_id, o.link_id, p_variant_id, p_order_id, p_order_item_id,
    p_quantity, p_unit_price, o.cost_price, 'reserved'
  )
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;


-- ════════════════════════════════════════════════════════════════════════════
-- 6. release_supplier_allocations (internal; idempotent)
-- ════════════════════════════════════════════════════════════════════════════
-- reserved/confirmed -> released: the units go back to the sellable pool.
-- fulfilled -> cancelled: KROV already bought it from the supplier; a human
-- decides what happens to that bottle. It is NEVER added to stock here.
-- Already released/cancelled rows are untouched, so calling this any number of
-- times (sweep, deny, webhook, trigger) has the effect of calling it once.
CREATE OR REPLACE FUNCTION public.release_supplier_allocations(
  p_order_id UUID,
  p_reason   TEXT
) RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count INT;
BEGIN
  UPDATE public.supplier_allocations
     SET status         = CASE WHEN fulfilled_at IS NOT NULL THEN 'cancelled' ELSE 'released' END,
         released_at    = CASE WHEN fulfilled_at IS NULL THEN now() ELSE released_at END,
         cancelled_at   = CASE WHEN fulfilled_at IS NOT NULL THEN now() ELSE cancelled_at END,
         release_reason = left(COALESCE(p_reason, 'released'), 120),
         updated_at     = now()
   WHERE order_id = p_order_id
     AND status IN ('reserved', 'confirmed', 'fulfilled');
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;


-- ════════════════════════════════════════════════════════════════════════════
-- 7. Order lifecycle hook (confirm on paid; release on denied / refunded)
-- ════════════════════════════════════════════════════════════════════════════
-- restore_variant_stock already releases (section 9); this trigger is the
-- safety net for any path that denies or refunds an order without calling it.
CREATE OR REPLACE FUNCTION public.tg_orders_supplier_allocations()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.supplier_allocations WHERE order_id = NEW.id) THEN
    RETURN NULL;
  END IF;

  IF NEW.order_status = 'denied' AND OLD.order_status IS DISTINCT FROM 'denied' THEN
    PERFORM public.release_supplier_allocations(NEW.id, 'order_denied');
  ELSIF NEW.payment_status = 'refunded' AND OLD.payment_status IS DISTINCT FROM 'refunded' THEN
    PERFORM public.release_supplier_allocations(NEW.id, 'payment_refunded');
  ELSIF NEW.payment_status = 'paid' AND OLD.payment_status IS DISTINCT FROM 'paid' THEN
    UPDATE public.supplier_allocations
       SET status = 'confirmed', confirmed_at = now(), updated_at = now()
     WHERE order_id = NEW.id AND status = 'reserved';
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_orders_supplier_allocations ON public.orders;
CREATE TRIGGER trg_orders_supplier_allocations
  AFTER UPDATE OF order_status, payment_status ON public.orders
  FOR EACH ROW
  WHEN (OLD.order_status   IS DISTINCT FROM NEW.order_status
     OR OLD.payment_status IS DISTINCT FROM NEW.payment_status)
  EXECUTE FUNCTION public.tg_orders_supplier_allocations();


-- ════════════════════════════════════════════════════════════════════════════
-- 8. place_order: physical stock first, then supplier stock
-- ════════════════════════════════════════════════════════════════════════════
-- Body = 20260804000200, unchanged except the blocks marked SUPPLIER (S):
--   (S1) for a bottle/set line, lock the variant and split the requested
--        quantity: physical = min(stock, qty), supplier = the rest
--   (S2) the order item records supplier_quantity (physical is generated)
--   (S3) physical units through decrease_variant_stock as before; supplier
--        units through reserve_supplier_units, which re-validates the offer
--        under the supplier lock and raises the same "Insufficient stock"
--        error when it cannot honour them - the whole order then rolls back
CREATE OR REPLACE FUNCTION public.place_order(
  p_payload JSONB
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user_id        UUID := auth.uid();
  v_order_id       UUID;
  v_order_number   BIGINT;

  v_cust_name      TEXT;
  v_cust_email     TEXT;
  v_cust_phone     TEXT;

  v_ship_address   TEXT;
  v_canton_code    TEXT;
  v_canton_name    TEXT;
  v_province_name  TEXT;
  v_district       TEXT;
  v_ship_reference TEXT;

  v_items_json      JSONB;
  v_item            JSONB;
  v_variant_id      UUID;
  v_quantity        INT;
  v_variant         RECORD;
  v_effective_price NUMERIC(12,2);
  v_line_total      NUMERIC(12,2);
  v_subtotal        NUMERIC(12,2) := 0;
  v_item_count      INT := 0;

  v_ship_calc       JSONB;
  v_ship_cost       NUMERIC(12,2);
  v_total           NUMERIC(12,2);
  v_notes           TEXT;

  -- ▼▼▼ WHOLESALE (A) ▼▼▼
  v_is_wholesale    BOOLEAN := FALSE;
  v_billing_company TEXT;
  v_billing_tax_id  TEXT;
  v_was_wholesale   BOOLEAN;
  -- ▲▲▲ WHOLESALE (A) ▲▲▲

  -- ▼▼▼ SUPPLIER (S) ▼▼▼
  v_locked_stock    INT;
  v_physical_qty    INT;
  v_supplier_qty    INT;
  v_order_item_id   UUID;
  -- ▲▲▲ SUPPLIER (S) ▲▲▲
BEGIN
  -- ════════ 1. Customer block ════════
  v_cust_name  := NULLIF(TRIM(p_payload->'customer'->>'name'),  '');
  v_cust_email := NULLIF(LOWER(TRIM(p_payload->'customer'->>'email')), '');
  v_cust_phone := NULLIF(TRIM(p_payload->'customer'->>'phone'), '');

  IF v_cust_name  IS NULL THEN RAISE EXCEPTION 'customer.name is required';  END IF;
  IF v_cust_phone IS NULL THEN RAISE EXCEPTION 'customer.phone is required'; END IF;
  IF v_cust_email IS NULL OR v_cust_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' THEN
    RAISE EXCEPTION 'customer.email is missing or invalid';
  END IF;

  -- ════════ 2. Shipping block ════════
  v_ship_address   := NULLIF(TRIM(p_payload->'shipping'->>'address'),       '');
  v_canton_code    := NULLIF(TRIM(p_payload->'shipping'->>'canton_code'),   '');
  v_canton_name    := NULLIF(TRIM(p_payload->'shipping'->>'canton_name'),   '');
  v_province_name  := NULLIF(TRIM(p_payload->'shipping'->>'province_name'), '');
  v_district       := NULLIF(TRIM(p_payload->'shipping'->>'district'),      '');
  v_ship_reference := NULLIF(TRIM(p_payload->'shipping'->>'reference'),     '');

  IF v_ship_address  IS NULL THEN RAISE EXCEPTION 'shipping.address (señas) is required'; END IF;
  IF v_canton_code   IS NULL THEN RAISE EXCEPTION 'shipping.canton_code is required';     END IF;
  IF v_canton_name   IS NULL THEN RAISE EXCEPTION 'shipping.canton_name is required';     END IF;
  IF v_province_name IS NULL THEN RAISE EXCEPTION 'shipping.province_name is required';   END IF;

  v_notes := NULLIF(TRIM(p_payload->>'notes'), '');

  -- ════════ 3. Items block — structural validation ════════
  v_items_json := p_payload->'items';
  IF v_items_json IS NULL
     OR jsonb_typeof(v_items_json) <> 'array'
     OR jsonb_array_length(v_items_json) = 0 THEN
    RAISE EXCEPTION 'items must be a non-empty array';
  END IF;

  -- ▼▼▼ WHOLESALE (A): is the buyer an APPROVED wholesale account? ▼▼▼
  IF v_user_id IS NOT NULL THEN
    SELECT wp.company_name, wp.tax_id
      INTO v_billing_company, v_billing_tax_id
      FROM public.profiles pr
      JOIN public.wholesale_profiles wp ON wp.user_id = pr.id
     WHERE pr.id = v_user_id
       AND pr.role = 'wholesale'
       AND wp.application_status = 'approved';
    v_is_wholesale := FOUND;
  END IF;
  -- ▲▲▲ WHOLESALE (A) ▲▲▲

  -- ════════ 4. Create the order shell ════════
  INSERT INTO public.orders (
    user_id,
    customer_name, customer_email, customer_phone,
    shipping_address, shipping_canton, shipping_district,
    shipping_province, shipping_reference,
    shipping_method, shipping_cost,
    subtotal, tax, discount, total,
    order_status, payment_status,
    source, notes,
    is_wholesale_order, billing_company_name, billing_tax_id
  ) VALUES (
    v_user_id,
    v_cust_name, v_cust_email, v_cust_phone,
    v_ship_address, v_canton_name, v_district,
    v_province_name, v_ship_reference,
    'delivery', 0,
    0, 0, 0, 0,
    'pending', 'pending',
    'web', v_notes,
    v_is_wholesale, v_billing_company, v_billing_tax_id
  )
  RETURNING id, order_number INTO v_order_id, v_order_number;

  -- ════════ 5. Per-item: re-validate from DB, snapshot, decrement inventory ════════
  FOR v_item IN SELECT * FROM jsonb_array_elements(v_items_json)
  LOOP
    v_variant_id := (v_item->>'variant_id')::UUID;
    v_quantity   := (v_item->>'quantity')::INT;

    IF v_variant_id IS NULL THEN
      RAISE EXCEPTION 'items[].variant_id is required';
    END IF;
    IF v_quantity IS NULL OR v_quantity <= 0 THEN
      RAISE EXCEPTION 'items[].quantity must be a positive integer';
    END IF;

    SELECT pv.id, pv.product_id, pv.price, pv.offer_price, pv.is_on_offer,
           pv.is_active, pv.stock, pv.product_type, pv.size_ml, pv.sku,
           pv.is_wholesale_enabled, pv.wholesale_price, pv.min_wholesale_quantity,
           p.name AS product_name, b.name AS brand_name
      INTO v_variant
      FROM public.product_variants pv
      JOIN public.products p ON p.id = pv.product_id
      JOIN public.brands   b ON b.id = p.brand_id
     WHERE pv.id = v_variant_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Variant % no longer exists.', v_variant_id;
    END IF;

    IF NOT v_variant.is_active THEN
      RAISE EXCEPTION 'Variant % (%) is no longer available for sale.',
        v_variant.sku, v_variant.product_name;
    END IF;

    -- ▼▼▼ WHOLESALE (B): wholesale price first, then retail offer, then list ▼▼▼
    IF v_is_wholesale
       AND v_variant.is_wholesale_enabled
       AND v_variant.wholesale_price IS NOT NULL
       AND v_variant.min_wholesale_quantity IS NOT NULL
       AND v_quantity >= v_variant.min_wholesale_quantity THEN
      v_effective_price := v_variant.wholesale_price;
      v_was_wholesale   := TRUE;
    ELSIF v_variant.is_on_offer AND v_variant.offer_price IS NOT NULL THEN
      v_effective_price := v_variant.offer_price;
      v_was_wholesale   := FALSE;
    ELSE
      v_effective_price := v_variant.price;
      v_was_wholesale   := FALSE;
    END IF;
    -- ▲▲▲ WHOLESALE (B) ▲▲▲

    v_line_total := v_effective_price * v_quantity;
    v_subtotal   := v_subtotal + v_line_total;
    v_item_count := v_item_count + v_quantity;

    -- ▼▼▼ SUPPLIER (S1): split a bottle/set line, physical stock first ▼▼▼
    -- The row lock is the same one decrease_variant_stock takes below; holding
    -- it from here means the split is computed on the stock that will be sold.
    v_supplier_qty := 0;
    v_physical_qty := v_quantity;
    IF v_variant.product_type::text IN ('full_size', 'set') THEN
      SELECT stock INTO v_locked_stock
        FROM public.product_variants
       WHERE id = v_variant.id
         FOR UPDATE;
      v_physical_qty := LEAST(GREATEST(COALESCE(v_locked_stock, 0), 0), v_quantity);
      v_supplier_qty := v_quantity - v_physical_qty;
    END IF;
    -- ▲▲▲ SUPPLIER (S1) ▲▲▲

    INSERT INTO public.order_items (
      order_id, variant_id,
      product_name, brand_name, product_type, size_ml, sku,
      quantity, unit_price, line_total,
      was_wholesale_price,
      supplier_quantity      -- ▼ SUPPLIER (S2) ▼
    ) VALUES (
      v_order_id, v_variant.id,
      v_variant.product_name, v_variant.brand_name, v_variant.product_type,
      v_variant.size_ml, v_variant.sku,
      v_quantity, v_effective_price, v_line_total,
      v_was_wholesale,
      v_supplier_qty         -- ▲ SUPPLIER (S2) ▲
    )
    RETURNING id INTO v_order_item_id;

    -- Decant lines draw from the shared ml pool; every other type uses variant.stock.
    IF v_variant.product_type = 'decant' THEN
      PERFORM public.decrease_decant_pool(
        v_variant.product_id,
        v_variant.size_ml * v_quantity,
        v_order_id
      );
    -- ▼▼▼ SUPPLIER (S3): bottles/sets take physical units, then supplier units ▼▼▼
    ELSIF v_variant.product_type::text IN ('full_size', 'set') THEN
      IF v_physical_qty > 0 THEN
        PERFORM public.decrease_variant_stock(v_variant.id, v_physical_qty, v_order_id);
      END IF;
      IF v_supplier_qty > 0 THEN
        PERFORM public.reserve_supplier_units(
          v_variant.id, v_supplier_qty, v_order_id, v_order_item_id, v_effective_price
        );
      END IF;
    -- ▲▲▲ SUPPLIER (S3) ▲▲▲
    ELSE
      PERFORM public.decrease_variant_stock(v_variant.id, v_quantity, v_order_id);
    END IF;
  END LOOP;

  -- ════════ 6. Authoritative shipping cost ════════
  v_ship_calc := public.calculate_shipping_cost(v_canton_code, v_subtotal);
  v_ship_cost := (v_ship_calc->>'cost')::NUMERIC(12,2);
  v_total     := v_subtotal + v_ship_cost;

  -- ════════ 7. Finalize totals ════════
  UPDATE public.orders
     SET subtotal      = v_subtotal,
         shipping_cost = v_ship_cost,
         total         = v_total
   WHERE id = v_order_id;

  -- ════════ 8. Clear server cart for authenticated users ════════
  IF v_user_id IS NOT NULL THEN
    DELETE FROM public.cart_items WHERE user_id = v_user_id;
  END IF;

  -- ════════ 9. Return summary ════════
  RETURN jsonb_build_object(
    'order_id',           v_order_id,
    'order_number',       v_order_number,
    'subtotal',           v_subtotal,
    'shipping_cost',      v_ship_cost,
    'total',              v_total,
    'item_count',         v_item_count,
    'is_wholesale_order', v_is_wholesale,
    'shipping',           v_ship_calc
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.place_order(JSONB) FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION public.place_order(JSONB) TO anon, authenticated;


-- ════════════════════════════════════════════════════════════════════════════
-- 9. restore_variant_stock: physical units only + release supplier units
-- ════════════════════════════════════════════════════════════════════════════
-- Body = 20261127000400 plus the SUPPLIER (S) blocks:
--   (S1) release this order's supplier allocations FIRST, before the
--        already-restored guard, so a re-run still converges (idempotent)
--   (S2) a bottle/set line gives back physical_quantity, never quantity; a
--        line with no physical units touches no stock at all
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
  -- ▼ SUPPLIER (S) ▼
  v_physical_qty     INT;
  v_released         INT := 0;
  -- ▲ SUPPLIER (S) ▲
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

  -- ▼▼▼ SUPPLIER (S1): supplier units go back to the supplier pool, never to stock ▼▼▼
  v_released := public.release_supplier_allocations(p_order_id, 'stock_restored');
  -- ▲▲▲ SUPPLIER (S1) ▲▲▲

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
      'items_skipped',  0,
      'supplier_allocations_released', v_released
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
    SELECT variant_id, quantity, physical_quantity, sku, product_name, product_type, size_ml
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

    -- ▼▼▼ SUPPLIER (S2): only the units that came off the shelf go back on it ▼▼▼
    v_physical_qty := COALESCE(v_item.physical_quantity, v_item.quantity);
    IF v_physical_qty <= 0 THEN
      -- Entirely supplier-backed: S1 released it; there is no stock to restore.
      v_restored_count := v_restored_count + 1;
      CONTINUE;
    END IF;
    -- ▲▲▲ SUPPLIER (S2) ▲▲▲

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
       SET stock = stock + v_physical_qty
     WHERE id = v_item.variant_id;

    INSERT INTO public.stock_movements (
      variant_id, previous_stock, new_stock, delta, reason, reference_id, performed_by
    ) VALUES (
      v_item.variant_id,
      v_current_stock,
      v_current_stock + v_physical_qty,
      v_physical_qty,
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
    'items_skipped',  v_skipped_count,
    'supplier_allocations_released', v_released
  );
END;
$$;

REVOKE ALL ON FUNCTION public.restore_variant_stock(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.restore_variant_stock(UUID) TO authenticated, service_role;


-- ════════════════════════════════════════════════════════════════════════════
-- 10. Grants for the new functions
-- ════════════════════════════════════════════════════════════════════════════
REVOKE ALL ON FUNCTION public.tg_order_items_supplier_split_immutable()            FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.tg_orders_supplier_allocations()                     FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.supplier_variant_offer(UUID, NUMERIC)                FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reserve_supplier_units(UUID, INT, UUID, UUID, NUMERIC) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.release_supplier_allocations(UUID, TEXT)             FROM PUBLIC, anon, authenticated;

-- The storefront's only window into supplier stock.
REVOKE ALL ON FUNCTION public.get_supplier_offers(UUID[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_supplier_offers(UUID[]) TO anon, authenticated, service_role;


-- ============================================================================
-- VERIFICATION (run after applying)
-- ============================================================================
-- 1. Both re-declared functions carry the supplier blocks:
--    SELECT pg_get_functiondef('public.place_order(jsonb)'::regprocedure)           LIKE '%reserve_supplier_units%',  -- true
--           pg_get_functiondef('public.restore_variant_stock(uuid)'::regprocedure)  LIKE '%physical_quantity%';       -- true
--
-- 2. Existing order lines kept their meaning (no row has supplier units yet):
--    SELECT COUNT(*) FILTER (WHERE supplier_quantity <> 0)          AS supplier_lines,   -- 0
--           COUNT(*) FILTER (WHERE physical_quantity <> quantity)   AS mismatched        -- 0
--      FROM public.order_items;
--
-- 3. Internals are not callable through the API (all false):
--    SELECT has_function_privilege('anon',          'public.reserve_supplier_units(uuid,integer,uuid,uuid,numeric)', 'EXECUTE'),
--           has_function_privilege('authenticated', 'public.reserve_supplier_units(uuid,integer,uuid,uuid,numeric)', 'EXECUTE'),
--           has_function_privilege('authenticated', 'public.supplier_variant_offer(uuid,numeric)', 'EXECUTE'),
--           has_function_privilege('authenticated', 'public.release_supplier_allocations(uuid,text)', 'EXECUTE');
--
-- 4. The public read works and returns nothing while Eclipse is off:
--    SELECT * FROM public.get_supplier_offers(ARRAY(SELECT id FROM public.product_variants LIMIT 50));  -- 0 rows
--
-- 5. Behaviour: supabase/tests/20261130000100_supplier_inventory_test.sql
-- ============================================================================
