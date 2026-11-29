import { supabase } from "@/lib/supabase/client";
import { isDecantCombo, type ComboComponentStock } from "@/lib/stock";
import type { ComboItem, ProductCardData, ProductDetailData } from "@/types/product";

/**
 * Decant combos on the storefront: which perfumes a combo pours, and their pools.
 *
 * A combo variant (`product_type = 'decant_combo'`) has no stock of its own; its
 * units are the perfume that runs out first (see `availableUnits` in
 * lib/stock.ts). That rule needs each perfume's pool, and the perfume may be
 * HIDDEN from the catalog — RLS then hides its `products` row from visitors,
 * while the owner's rule is that visibility must not matter. So the pools are
 * read through `get_combo_components` (SECURITY DEFINER), never through a
 * PostgREST embed.
 *
 * Usage: fetch once per page for the products that have a combo variant, then
 * attach. Products without combo variants are returned untouched and cost no
 * round-trip. A failed lookup leaves the combos with no components, which reads
 * as 0 units — a combo is never sold on liquid nobody could confirm.
 */

/** One row of `get_combo_components`. NUMERIC columns may arrive as strings. */
export interface ComboComponentRow {
  combo_product_id: string;
  source_product_id: string;
  position: number;
  name: string;
  brand_name: string | null;
  slug: string;
  is_listed: boolean;
  decant_stock_ml: number | string | null;
}

/** Combo product id -> its perfumes, in display order. */
export type ComboItemsByProduct = ReadonlyMap<string, ComboItem[]>;

/** The RPC refuses more than this per call. */
const RPC_MAX_IDS = 500;

const EMPTY: ComboItemsByProduct = new Map();

function toNumber(value: number | string | null): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** Group RPC rows by combo, each list ordered by `position` (then name). */
export function groupComboRows(rows: readonly ComboComponentRow[]): Map<string, ComboItem[]> {
  const sorted = [...rows].sort(
    (a, b) =>
      a.position - b.position ||
      a.name.localeCompare(b.name, "es") ||
      (a.source_product_id < b.source_product_id ? -1 : a.source_product_id > b.source_product_id ? 1 : 0)
  );

  const byCombo = new Map<string, ComboItem[]>();
  for (const row of sorted) {
    const list = byCombo.get(row.combo_product_id) ?? [];
    list.push({
      productId: row.source_product_id,
      name: row.name,
      brand: row.brand_name,
      slug: row.slug,
      isListed: row.is_listed === true,
      poolMl: toNumber(row.decant_stock_ml),
    });
    byCombo.set(row.combo_product_id, list);
  }
  return byCombo;
}

/** The stock view of a combo's perfumes (uniform size: ml comes from the variant). */
export function toComboComponents(items: readonly ComboItem[] | undefined): ComboComponentStock[] {
  return (items ?? []).map((item) => ({ pool_ml: item.poolMl }));
}

/**
 * Give a combo variant its perfumes' pools. Any other variant is returned as is
 * (same reference). A combo whose perfumes are unknown gets an EMPTY list, which
 * `availableUnits` reads as 0 units.
 */
export function withComboStock<V extends { product_type: string }>(
  variant: V,
  items: readonly ComboItem[] | undefined
): V {
  if (!isDecantCombo(variant.product_type)) return variant;
  return { ...variant, combo_components: toComboComponents(items) };
}

type VariantCarrier = {
  id: string;
  featured_variant?: { product_type: string } | null;
  variants?: { product_type: string }[];
  product_variants?: { product_type: string }[];
};

/** Ids of the products that sell at least one combo variant. */
export function comboProductIds(products: readonly VariantCarrier[]): string[] {
  const ids = new Set<string>();
  for (const product of products) {
    const all = [
      ...(product.featured_variant ? [product.featured_variant] : []),
      ...(product.variants ?? []),
      ...(product.product_variants ?? []),
    ];
    if (all.some((v) => isDecantCombo(v.product_type))) ids.add(product.id);
  }
  return [...ids];
}

/** A catalog card with its combo variants' stock attached. */
export function attachCombosToCard(
  card: ProductCardData,
  byProduct: ComboItemsByProduct
): ProductCardData {
  const items = byProduct.get(card.id);
  return {
    ...card,
    featured_variant: card.featured_variant ? withComboStock(card.featured_variant, items) : null,
    ...(card.variants ? { variants: card.variants.map((v) => withComboStock(v, items)) } : {}),
  };
}

/** The detail payload with its combo variants' stock and the perfume list attached. */
export function attachCombosToDetail(
  product: ProductDetailData,
  byProduct: ComboItemsByProduct
): ProductDetailData {
  const items = byProduct.get(product.id);
  const hasCombo = product.product_variants.some((v) => isDecantCombo(v.product_type));
  if (!hasCombo) return product;
  return {
    ...product,
    product_variants: product.product_variants.map((v) => withComboStock(v, items)),
    combo_items: items ?? [],
  };
}

/**
 * Perfumes (with pools) of the given combo products. Never throws: a failed
 * chunk is logged and its combos simply have no components (= 0 units).
 */
export async function fetchComboItems(productIds: readonly string[]): Promise<ComboItemsByProduct> {
  const ids = [...new Set(productIds)];
  if (ids.length === 0) return EMPTY;

  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += RPC_MAX_IDS) chunks.push(ids.slice(i, i + RPC_MAX_IDS));

  const results = await Promise.all(
    chunks.map(async (chunk) => {
      const { data, error } = await supabase.rpc("get_combo_components", {
        p_combo_product_ids: chunk,
      });
      if (error) {
        console.error("fetchComboItems failed:", error.message);
        return [] as ComboComponentRow[];
      }
      return (data ?? []) as ComboComponentRow[];
    })
  );

  return groupComboRows(results.flat());
}

/** Attach combo stock to a list of cards, with at most one lookup per 500 combos. */
export async function withCardCombos(cards: ProductCardData[]): Promise<ProductCardData[]> {
  const ids = comboProductIds(cards);
  if (ids.length === 0) return cards;
  const byProduct = await fetchComboItems(ids);
  return cards.map((card) => attachCombosToCard(card, byProduct));
}
