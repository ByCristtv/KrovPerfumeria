import { availableUnits, isDecantCombo, type ComboComponentStock } from "@/lib/stock";
import { cardPrice } from "@/lib/catalog/cardState";
import type { ProductGender } from "@/types/product";
import type { ProductOrderBy } from "@/types/productFilter";

/**
 * The decants catalogue's membership and order, decided in one pure place.
 *
 * A product belongs to /decants when it is active and at least ONE of its
 * active decant variants can be poured right now — `floor(pool / size) >= 1`,
 * the same rule as the card (`resolveDecantCardState`) and the cart
 * (`availableUnits`). A decant COMBO counts the same way, judged by its
 * perfumes' pools (the one that runs out first), never by its own product's. A perfume whose decants exist but whose pool is empty is
 * not "a decant you can buy", so it is not listed (the catalogue used to show
 * it as "Sin decants disponibles").
 *
 * Price sorting uses the CHEAPEST POURABLE DECANT at the price the customer is
 * charged (offers count, see `cardPrice`) — the "Desde ₡X" the card shows —
 * never the bottle's price, which is what the main catalogue's
 * `featured_variant(price)` ordering would have used.
 */

/** One active decant variant row as the eligibility query reads it. */
export interface DecantVariantRow {
  product_id: string;
  /** Absent on older payloads = a plain decant. */
  product_type?: "decant" | "decant_combo";
  price: number;
  offer_price: number | null;
  is_on_offer: boolean;
  size_ml: number;
  stock: number;
  product: {
    id: string;
    name: string;
    is_active: boolean;
    is_trending: boolean | null;
    decant_stock_ml: number | null;
    gender: ProductGender | null;
  } | null;
}

/** A product that can be listed on /decants. */
export interface DecantListing {
  productId: string;
  name: string;
  gender: ProductGender | null;
  isTrending: boolean;
  /** Cheapest pourable decant, charged price; null when no pourable decant carries a valid price. */
  fromPrice: number | null;
}

/**
 * Fold decant variant rows into one listing per product that has at least one
 * pourable decant. Inactive parents and decants the pool cannot fill are
 * dropped here, whatever the query returned.
 */
export function buildDecantListings(
  rows: readonly DecantVariantRow[],
  /** Combo product id -> its perfumes' pools. A combo missing here is unpourable. */
  comboComponents: ReadonlyMap<string, readonly ComboComponentStock[]> = new Map()
): DecantListing[] {
  const byProduct = new Map<string, DecantListing>();

  for (const row of rows) {
    const product = row.product;
    if (!product || product.is_active !== true) continue;

    const type = row.product_type ?? "decant";
    const units = availableUnits(
      {
        product_type: type,
        size_ml: Number(row.size_ml),
        stock: row.stock,
        combo_components: isDecantCombo(type) ? (comboComponents.get(product.id) ?? []) : undefined,
      },
      product.decant_stock_ml
    );
    if (!(units >= 1)) continue;

    const charged = cardPrice({
      id: "",
      price: Number(row.price),
      offer_price: row.offer_price === null ? null : Number(row.offer_price),
      is_on_offer: row.is_on_offer,
      stock: row.stock,
      size_ml: Number(row.size_ml),
      product_type: type,
    }).current;

    const existing = byProduct.get(product.id);
    if (!existing) {
      byProduct.set(product.id, {
        productId: product.id,
        name: product.name,
        gender: product.gender,
        isTrending: product.is_trending === true,
        fromPrice: charged,
      });
    } else if (charged !== null && (existing.fromPrice === null || charged < existing.fromPrice)) {
      existing.fromPrice = charged;
    }
  }

  return [...byProduct.values()];
}

const collator = new Intl.Collator("es", { sensitivity: "base", numeric: true });

/** Missing prices always sort last, whatever the direction. */
function comparePrice(a: number | null, b: number | null, direction: 1 | -1): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return (a - b) * direction;
}

/** Deterministic tie-break so equal keys never reshuffle between pages. */
function tieBreak(a: DecantListing, b: DecantListing): number {
  return collator.compare(a.name, b.name) || (a.productId < b.productId ? -1 : a.productId > b.productId ? 1 : 0);
}

/**
 * Order listings. No explicit sort = trending first, then the cheapest decant —
 * the main catalogue's default, applied to decant prices.
 */
export function sortDecantListings(
  listings: readonly DecantListing[],
  orderBy?: ProductOrderBy
): DecantListing[] {
  const sorted = [...listings];
  sorted.sort((a, b) => {
    switch (orderBy) {
      case "price_asc":
        return comparePrice(a.fromPrice, b.fromPrice, 1) || tieBreak(a, b);
      case "price_desc":
        return comparePrice(a.fromPrice, b.fromPrice, -1) || tieBreak(a, b);
      case "name_asc":
        return tieBreak(a, b);
      case "name_desc":
        return -tieBreak(a, b);
      default:
        return (
          Number(b.isTrending) - Number(a.isTrending) ||
          comparePrice(a.fromPrice, b.fromPrice, 1) ||
          tieBreak(a, b)
        );
    }
  });
  return sorted;
}

/** Page window over an ordered id list, clamping a page past the end to the last page. */
export function paginateIds(
  ids: readonly string[],
  page: number,
  pageSize: number
): { pageIds: string[]; currentPage: number; totalPages: number } {
  const totalPages = Math.max(1, Math.ceil(ids.length / pageSize));
  const requested = Math.max(1, Math.floor(page) || 1);
  const currentPage = ids.length > 0 ? Math.min(requested, totalPages) : requested;
  const from = (currentPage - 1) * pageSize;
  return { pageIds: ids.slice(from, from + pageSize), currentPage, totalPages };
}
