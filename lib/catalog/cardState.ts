import { availableUnits, isDecantLike, resolveAvailability, sellableUnits } from "@/lib/stock";
import type { ProductCardData, ProductCardVariant } from "@/types/product";

/**
 * What a catalog card says about a product, decided in ONE place.
 *
 * A perfume can be had in up to three independent ways, and none of them stands
 * in for another:
 *
 *   1. its own bottle     KROV's physical stock of a full bottle / set
 *   2. the supplier       either the automated sync says KROV can sell the
 *                         supplier's bottle (the cart, no label), or an
 *                         admin verified it by hand ("Por encargo", WhatsApp).
 *                         Neither is KROV stock
 *   3. decants            poured from the parent's shared ml pool; a decant is
 *                         available only if floor(pool / size) >= 1. A decant
 *                         COMBO is treated as a decant here: poured on demand,
 *                         never a bottle, its units from its perfumes' pools
 *
 * The card shows ONE primary state, by strict precedence:
 *
 *   own bottle in stock              -> available / low_stock   (action: add to cart)
 *   else supplier units can be sold  -> supplier_backed         (action: add to cart; no badge)
 *   else supplier can be asked       -> made_to_order           (action: WhatsApp)
 *   else some decant is in stock     -> decants_only            (action: choose decant)
 *   else                             -> sold_out                (no action)
 *
 * Everything is derived from real purchasable variants - bottles from their own
 * stock, decants from the pool, the supplier from the verified flag. Nothing is
 * summed across variants and nothing is inferred from a neighbouring field (a
 * parent existing says nothing about its decants; a zero bottle says nothing
 * about the supplier).
 *
 * Pure and presentation-free on purpose: no React, no copy. The card decides how
 * to draw a state; it never decides which state it is.
 */

/** A bottle with this many units or fewer (but at least one) is "low stock". */
export const LOW_STOCK_THRESHOLD = 5;

export type CardStatus =
  | "available"
  | "low_stock"
  | "supplier_backed"
  | "made_to_order"
  | "decants_only"
  | "sold_out";

/**
 * The one thing the card's corner control does:
 *   add_to_cart    quick-add the presented bottle (the existing behavior)
 *   whatsapp       open a prefilled availability inquiry; never touches the cart
 *   choose_decant  go to the product page with the starting decant preselected,
 *                  where the existing variant selector picks the size
 *   none           nothing can be bought or asked about
 */
export type CardAction = "add_to_cart" | "whatsapp" | "choose_decant" | "none";

export interface CardPrice {
  /** What the customer pays for the presented variant; null if pricing is missing or invalid. */
  current: number | null;
  /** The struck-through list price. Set ONLY when there is a genuine discount. */
  original: number | null;
  /** Whole-percent saving (>= 1), or null. */
  discountPercent: number | null;
}

export interface CardState {
  status: CardStatus;
  action: CardAction;
  /** The variant this card presents: the bottle, or - for decants only - the starting decant. */
  presented: ProductCardVariant;
  /** "bottle" for a bottle or set, "decants" when the presented variant is a decant. */
  kind: "bottle" | "decants";
  /** Price facts for `presented` (and only for it). */
  price: CardPrice;
  /** Own units of the presented bottle; 0 unless the status is available / low_stock. */
  units: number;
  /**
   * What the cart may hold of the presented variant: own units plus sellable
   * supplier units. The quick-add cap; checkout decides authoritatively.
   */
  sellableUnits: number;
  /** Decants that can be bought right now, smallest first. */
  decantsAvailable: ProductCardVariant[];
  /** Smallest purchasable decant, in ml; null when there is none. */
  decantFromMl: number | null;
  /**
   * The bottle is orderable AND decants can be bought too. Drives a secondary
   * line only - never a second badge, never a second action.
   */
  alsoDecants: boolean;
}

export function isValidPrice(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * The price a variant is sold at, and the discount that is real.
 *
 * "What is charged" follows the rule `place_order` applies (an active offer with
 * an `offer_price` wins), so the card can never advertise a number the checkout
 * will not honor. The discount is shown only when it is genuine: both prices
 * valid, the list price above the charged one, and the whole-percent saving
 * positive. A misconfigured offer (offer >= list) is charged but not advertised.
 */
export function cardPrice(v: ProductCardVariant): CardPrice {
  const offerActive = v.is_on_offer === true && v.offer_price != null;
  const charged = offerActive ? v.offer_price : v.price;

  if (!isValidPrice(charged)) {
    return { current: null, original: null, discountPercent: null };
  }

  if (offerActive && isValidPrice(v.price) && v.price > charged) {
    const discountPercent = Math.round(((v.price - charged) / v.price) * 100);
    if (discountPercent > 0) {
      return { current: charged, original: v.price, discountPercent };
    }
  }

  return { current: charged, original: null, discountPercent: null };
}

/** The featured variant when it qualifies, otherwise the first (smallest) that does. */
function pickPrimary(
  candidates: ProductCardVariant[],
  featuredId: string | undefined
): ProductCardVariant | undefined {
  return candidates.find((v) => v.id === featuredId) ?? candidates[0];
}

/** Cheapest valid price first; ties (and unpriced variants) fall back to size. */
function cheapestFirst(a: ProductCardVariant, b: ProductCardVariant): number {
  const pa = cardPrice(a).current;
  const pb = cardPrice(b).current;
  if (pa !== null && pb !== null && pa !== pb) return pa - pb;
  if ((pa === null) !== (pb === null)) return pa === null ? 1 : -1;
  return a.size_ml - b.size_ml;
}

type CardInput = Pick<ProductCardData, "featured_variant" | "variants" | "decant_stock_ml">;

/** A product's variants split by kind, with the decants the pool can fill right now. */
interface VariantBreakdown {
  featured: ProductCardVariant | undefined;
  pool: number;
  /** Every variant, smallest first. */
  variants: ProductCardVariant[];
  bottles: ProductCardVariant[];
  decants: ProductCardVariant[];
  decantsAvailable: ProductCardVariant[];
  decantFromMl: number | null;
}

function breakdown(product: CardInput): VariantBreakdown | null {
  const featured = product.featured_variant ?? undefined;
  const pool = product.decant_stock_ml;

  const source =
    product.variants && product.variants.length > 0
      ? product.variants
      : featured
        ? [featured]
        : [];
  if (source.length === 0) return null;

  // Smallest first: a stable, predictable order for "first that qualifies".
  const variants = [...source].sort((a, b) => a.size_ml - b.size_ml);
  const bottles = variants.filter((v) => !isDecantLike(v.product_type));
  const decants = variants.filter((v) => isDecantLike(v.product_type));

  // A decant is purchasable only if the shared pool can fill at least one of it
  // (for a combo: if every one of its perfumes' pools can).
  const decantsAvailable = decants.filter((d) => availableUnits(d, pool) > 0);
  const decantFromMl =
    decantsAvailable.length > 0 ? Math.min(...decantsAvailable.map((d) => d.size_ml)) : null;

  return { featured, pool, variants, bottles, decants, decantsAvailable, decantFromMl };
}

/** The decants-only state: the cheapest purchasable decant leads ("Desde ₡X"). */
function decantsOnlyState(
  decantsAvailable: ProductCardVariant[],
  decantFromMl: number | null
): CardState {
  const start = [...decantsAvailable].sort(cheapestFirst)[0];
  return {
    decantsAvailable,
    decantFromMl,
    status: "decants_only",
    action: "choose_decant",
    presented: start,
    kind: "decants",
    price: cardPrice(start),
    units: 0,
    // No quick add: the decant is chosen on the product page.
    sellableUnits: 0,
    alsoDecants: false,
  };
}

/**
 * Resolve the card's state, or `null` when the product has no variant to present
 * (the card then renders nothing, as it always has).
 */
export function resolveCardState(product: CardInput): CardState | null {
  const parts = breakdown(product);
  if (!parts) return null;
  const { featured, pool, variants, bottles, decantsAvailable, decantFromMl } = parts;

  const statusOf = (b: ProductCardVariant) => resolveAvailability(b, pool).status;
  const inStock = bottles.filter((b) => statusOf(b) === "in_stock");
  const supplierBacked = bottles.filter((b) => statusOf(b) === "supplier_backed");
  const orderable = bottles.filter((b) => statusOf(b) === "made_to_order");

  const base = {
    decantsAvailable,
    decantFromMl,
  };

  // 1 ── KROV owns the bottle.
  const owned = pickPrimary(inStock, featured?.id);
  if (owned) {
    const units = availableUnits(owned, pool);
    const price = cardPrice(owned);
    return {
      ...base,
      status: units <= LOW_STOCK_THRESHOLD ? "low_stock" : "available",
      // A bottle with no usable price cannot be quick-added at an undefined price.
      action: price.current === null ? "none" : "add_to_cart",
      presented: owned,
      kind: "bottle",
      price,
      units,
      // Supplier units of the same bottle, if any, extend the cart's cap.
      sellableUnits: sellableUnits(owned, pool),
      alsoDecants: false,
    };
  }

  // 2 ── Not on KROV's shelf, but the supplier sync says it can be sold.
  const sourced = pickPrimary(supplierBacked, featured?.id);
  if (sourced) {
    const price = cardPrice(sourced);
    return {
      ...base,
      status: "supplier_backed",
      action: price.current === null ? "none" : "add_to_cart",
      presented: sourced,
      kind: "bottle",
      price,
      units: 0,
      sellableUnits: sellableUnits(sourced, pool),
      alsoDecants: decantsAvailable.length > 0,
    };
  }

  // 3 ── Not in stock, but the supplier can be asked.
  const ordered = pickPrimary(orderable, featured?.id);
  if (ordered) {
    return {
      ...base,
      status: "made_to_order",
      action: "whatsapp",
      presented: ordered,
      kind: "bottle",
      price: cardPrice(ordered),
      units: 0,
      sellableUnits: 0,
      alsoDecants: decantsAvailable.length > 0,
    };
  }

  // 4 ── No bottle by any route, but a decant can be bought.
  if (decantsAvailable.length > 0) {
    return decantsOnlyState(decantsAvailable, decantFromMl);
  }

  // 5 ── Nothing can be bought or asked about.
  const shown = featured ?? bottles[0] ?? variants[0];
  const listed = cardPrice(shown);
  return {
    ...base,
    status: "sold_out",
    action: "none",
    presented: shown,
    kind: isDecantLike(shown.product_type) ? "decants" : "bottle",
    // The price stays readable, but a promotion on something nobody can buy is
    // not advertised: no struck-through price, no discount badge.
    price: { current: listed.current, original: null, discountPercent: null },
    units: 0,
    sellableUnits: 0,
    alsoDecants: false,
  };
}

/**
 * The card as the decants catalogue (/decants) draws it: the product is offered
 * ONLY through its decants, whatever its bottle is doing.
 *
 *   some decant can be poured  -> decants_only, presenting the CHEAPEST purchasable
 *                                 decant (charged price, offers included), which
 *                                 is the "Disponibles desde ₡X" figure
 *   none can                   -> sold_out with NO price: a bottle's price is never
 *                                 a decant price, and a decant nobody can buy has
 *                                 no "from" figure to advertise
 *
 * Availability is the same rule as everywhere else (floor(pool / size) >= 1), so
 * a size the pool cannot fill never sets the minimum. `null` only when the
 * product has no variant at all.
 */
export function resolveDecantCardState(product: CardInput): CardState | null {
  const parts = breakdown(product);
  if (!parts) return null;
  const { featured, variants, decants, decantsAvailable, decantFromMl } = parts;

  if (decantsAvailable.length > 0) {
    return decantsOnlyState(decantsAvailable, decantFromMl);
  }

  return {
    decantsAvailable,
    decantFromMl,
    status: "sold_out",
    action: "none",
    // Prefer a decant so the presentation line describes a decant; the price is
    // withheld either way.
    presented: [...decants].sort(cheapestFirst)[0] ?? featured ?? variants[0],
    kind: "decants",
    price: { current: null, original: null, discountPercent: null },
    units: 0,
    sellableUnits: 0,
    alsoDecants: false,
  };
}
