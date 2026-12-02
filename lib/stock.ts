import type { ProductTypes } from "@/types/product";

/**
 * One perfume of a decant combo, as far as stock is concerned.
 *
 * Attached to each `decant_combo` variant by `lib/combos/components.ts` from the
 * `get_combo_components` RPC, which also reaches perfumes hidden from the
 * catalog: a combo depends on its perfumes' LIQUID only, never on whether they
 * are listed (owner decision, 2026-11-27).
 */
export interface ComboComponentStock {
  /** The perfume's shared decant pool (`products.decant_stock_ml`), in ml. */
  pool_ml: number | null | undefined;
  /**
   * ml of this perfume poured per combo unit. `null`/`undefined` = the variant's
   * `size_ml`, which is the only rule today ("a 5 ml combo is 5 ml of each").
   * Extension point for per-perfume amounts; the database mirrors it in
   * `decrease_combo_pools`.
   */
  ml_per_unit?: number | null;
}

/**
 * Minimal shape needed to compute a variant's sellable units.
 */
export interface StockableVariant {
  product_type: ProductTypes | string;
  size_ml: number;
  /** Manual stock column — authoritative for everything EXCEPT decants and combos. */
  stock: number;
  /**
   * `decant_combo` only: the pools of the perfumes it pours. Absent = not loaded
   * = 0 units (fail-closed): a combo is never sellable on unknown liquid.
   */
  combo_components?: readonly ComboComponentStock[] | null;
}

/** A combo of decants: pours `size_ml` from SEVERAL perfumes' pools. */
export function isDecantCombo(productType: ProductTypes | string): boolean {
  return productType === "decant_combo";
}

/**
 * Sold from decant liquid (a plain decant or a combo) rather than from units on
 * a shelf. Such variants never carry their own stock and are never "Por encargo".
 */
export function isDecantLike(productType: ProductTypes | string): boolean {
  return productType === "decant" || productType === "decant_combo";
}

function unitsFromPool(poolMl: number | null | undefined, mlPerUnit: number): number {
  const pool = Number(poolMl);
  if (!Number.isFinite(pool) || pool <= 0) return 0;
  if (!Number.isFinite(mlPerUnit) || mlPerUnit <= 0) return 0;
  return Math.floor(pool / mlPerUnit);
}

/**
 * Units of a combo = the perfume that runs out first:
 *
 *   min over perfumes of floor(pool_ml / ml_per_unit)
 *
 * Same rule the database applies when it sells (`decrease_combo_pools` takes
 * `size_ml * qty` from every pool and refuses if any is short).
 */
function comboUnits(variant: StockableVariant): number {
  const components = variant.combo_components;
  if (!components || components.length === 0) return 0;

  let units = Number.POSITIVE_INFINITY;
  for (const component of components) {
    const ml = component.ml_per_unit ?? variant.size_ml;
    units = Math.min(units, unitsFromPool(component.pool_ml, Number(ml)));
    if (units === 0) return 0;
  }
  return units;
}

/**
 * Sellable units for a variant — the single source of truth for "how many
 * can I buy" across catalog, detail, cart, checkout and quantity selectors.
 *
 * Decants do NOT persist stock on the variant (it stays 0). Their inventory
 * is the parent product's shared ml pool (`products.decant_stock_ml`), so the
 * available units are derived:
 *
 *   availableUnits = floor(decant_stock_ml / variant.size_ml)
 *
 * Decant combos do not use the parent's pool at all: they pour from each of
 * their perfumes' pools (`variant.combo_components`), see `comboUnits`.
 *
 * Every other variant type (full_size, set, …) keeps using its own `stock`
 * column exactly as before.
 *
 * @param variant       The variant (product_type, size_ml, stock[, combo_components]).
 * @param decantPoolMl  Parent product's `decant_stock_ml`. Only consulted for
 *                      plain decants; pass null/undefined when unknown.
 */
export function availableUnits(
  variant: StockableVariant,
  decantPoolMl: number | null | undefined
): number {
  if (variant.product_type === "decant") {
    return unitsFromPool(decantPoolMl, variant.size_ml);
  }
  if (isDecantCombo(variant.product_type)) {
    return comboUnits(variant);
  }
  return variant.stock;
}

/**
 * Convenience: can KROV ship this variant from its OWN inventory right now?
 *
 * This is physical availability only. It is deliberately blind to supplier
 * availability, which is why the cart, checkout and structured-data callers can
 * keep using it unchanged: a made-to-order variant is NOT in stock here, and
 * must never become buyable through any path that asks this question. Use
 * {@link resolveAvailability} when deciding what to SHOW or which action to offer.
 */
export function isInStock(
  variant: StockableVariant,
  decantPoolMl: number | null | undefined
): boolean {
  return availableUnits(variant, decantPoolMl) > 0;
}

/**
 * The four customer-facing states of a variant.
 *
 *   in_stock         KROV owns sellable units  -> normal add-to-cart flow.
 *   supplier_backed  none owned, but the automated supplier sync says the
 *                    supplier can provide it -> normal add-to-cart flow, no
 *                    label; the units are reserved from the supplier at
 *                    checkout (and the owner's delivery note, if any, shown).
 *   made_to_order    none owned, an admin verified the supplier by hand
 *                    ("Por encargo") -> WhatsApp inquiry only; never the cart.
 *   sold_out         none of the above ("Agotado") -> no purchase, no inquiry.
 *
 * Derived on demand; never stored, so it can never disagree with the inventory
 * it summarises.
 */
export type AvailabilityStatus = "in_stock" | "supplier_backed" | "made_to_order" | "sold_out";

/**
 * A variant as `resolveAvailability` reads it: the stock shape plus the two
 * supplier signals. Both are optional/nullable on purpose - payloads fetched
 * by a query that does not carry them must read as "not available from the
 * supplier", never as "available".
 */
export interface SupplierAwareVariant extends StockableVariant {
  /**
   * Manual "Por encargo" flag (admin verified the supplier by hand). For a
   * bottle LINKED to a live supplier sync, lib/suppliers/storefront.ts forces it
   * to false: the sync, not the hand-set flag, decides that bottle.
   */
  supplier_available?: boolean | null;
  /**
   * Sellable SUPPLIER units, as computed by the database (get_supplier_offers:
   * fresh sync, confirmed mapping, buffer, caps, reservations, kill switch).
   * Attached server-side by lib/suppliers/storefront.ts; never computed here
   * and never trusted from a client. Absent = 0.
   */
  supplier_units?: number | null;
}

export interface Availability {
  status: AvailabilityStatus;
  /**
   * Units KROV can ship from its OWN inventory (decant-aware) - the same number
   * `availableUnits` returns. 0 unless `status` is `in_stock`. Supplier units
   * never count here, so "Últimas N unidades" and SEO stay about KROV's stock.
   */
  units: number;
  /** Supplier units sellable on top of `units` (0 for decants and combos). */
  supplierUnits: number;
  /** Everything the cart may hold for this variant: `units + supplierUnits`. */
  sellableUnits: number;
  /** The normal purchase flow (cart -> checkout) may be offered. */
  canAddToCart: boolean;
  /** The WhatsApp availability inquiry may be offered. */
  canInquire: boolean;
}

function availability(status: AvailabilityStatus, units: number, supplier: number): Availability {
  const supplierUnits = status === "in_stock" || status === "supplier_backed" ? supplier : 0;
  return {
    status,
    units,
    supplierUnits,
    sellableUnits: units + supplierUnits,
    canAddToCart: status === "in_stock" || status === "supplier_backed",
    canInquire: status === "made_to_order",
  };
}

/**
 * Sellable supplier units of a variant, as attached by the server. 0 for a
 * decant or a combo (they are KROV's own liquid only) and for anything that is
 * not a positive whole number.
 */
export function supplierUnits(variant: SupplierAwareVariant): number {
  if (isDecantLike(variant.product_type)) return 0;
  const n = Number(variant.supplier_units);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

/**
 * Everything the cart may hold for a variant: own units plus supplier units.
 * The cart's quantity cap; checkout (place_order) re-decides authoritatively.
 */
export function sellableUnits(
  variant: SupplierAwareVariant,
  decantPoolMl: number | null | undefined
): number {
  return Math.max(0, availableUnits(variant, decantPoolMl)) + supplierUnits(variant);
}

/**
 * The single rule for what a variant is to a customer and which action it gets.
 * Cards, the detail page, the sticky bar and the variant selector must all ask
 * this instead of re-deriving it from `stock`.
 *
 *   1. Physical units > 0                       -> in_stock. Physical stock wins;
 *      supplier units, if any, are extra cart capacity on top (`supplierUnits`).
 *   2. No own units, but sellable supplier units (database-computed, attached
 *      server-side)                             -> supplier_backed (cart).
 *   3. No units at all, and `supplier_available` is exactly `true`, and the
 *      variant is neither a decant nor a combo  -> made_to_order (WhatsApp).
 *   4. Anything else                            -> sold_out.
 *
 * Fail-closed on purpose: `null`, `undefined` and any non-`true` / non-positive
 * value are "not available from the supplier". Decants and decant combos are
 * never supplier-backed nor made-to-order - their only inventory is KROV's own
 * ml pools (the database enforces the same rule with
 * `chk_decant_not_supplier_available`, `chk_decant_combo_not_supplier_available`
 * and the supplier_product_links guard; this keeps the UI correct even if a bad
 * row slipped through).
 *
 * @param variant       The variant (product_type, size_ml, stock, supplier
 *                      signals, and `combo_components` for a combo).
 * @param decantPoolMl  Parent product's `decant_stock_ml`; only consulted for plain decants.
 */
export function resolveAvailability(
  variant: SupplierAwareVariant,
  decantPoolMl: number | null | undefined
): Availability {
  const units = availableUnits(variant, decantPoolMl);
  const supplier = supplierUnits(variant);

  if (Number.isFinite(units) && units > 0) {
    return availability("in_stock", units, supplier);
  }

  if (supplier > 0) {
    return availability("supplier_backed", 0, supplier);
  }

  // Decants and combos are poured from KROV's own liquid only, never ordered
  // from the supplier (DB: chk_decant_not_supplier_available,
  // chk_decant_combo_not_supplier_available).
  if (!isDecantLike(variant.product_type) && variant.supplier_available === true) {
    return availability("made_to_order", 0, 0);
  }

  return availability("sold_out", 0, 0);
}
