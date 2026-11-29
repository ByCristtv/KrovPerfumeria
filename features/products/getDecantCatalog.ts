import { cache } from "react";
import { supabase } from "@/lib/supabase/client";
import { fetchComboItems, toComboComponents } from "@/lib/combos/components";
import type { ComboComponentStock } from "@/lib/stock";
import {
  getCatalogCardsByIds,
  resolveCategoryFilter,
  resolveSearchIds,
} from "@/features/products/getProducts";
import {
  buildDecantListings,
  paginateIds,
  sortDecantListings,
  type DecantListing,
  type DecantVariantRow,
} from "@/lib/catalog/decantCatalog";
import type { DecantCatalogFilters } from "@/lib/decantCatalogParams";
import { PRODUCTS_PAGE_SIZE, type CatalogPageResult } from "@/types/productFilter";

/**
 * Upper bound on active decant variant rows read per render. Membership and the
 * price order are decided in memory (a product's "Desde" price is the minimum
 * over its POURABLE decants, which PostgREST cannot compute), so the window has
 * to hold every active decant; the store runs a few hundred at most. Hitting
 * the cap is logged — raise it rather than let products silently fall out.
 */
const DECANT_VARIANT_CAP = 3000;

const EMPTY = (pageSize: number): CatalogPageResult => ({
  products: [],
  totalProducts: 0,
  currentPage: 1,
  totalPages: 1,
  hasNextPage: false,
  hasPreviousPage: false,
  pageSize,
});

/** Variant types the decants catalogue lists: plain decants and decant combos. */
const DECANT_LIKE_TYPES = ["decant", "decant_combo"] as const;

/** Every active decant / combo variant of an active product, with its parent's pool. */
async function fetchDecantVariantRows(): Promise<DecantVariantRow[] | null> {
  const { data, error } = await supabase
    .from("product_variants")
    .select(
      `product_id, product_type, price, offer_price, is_on_offer, size_ml, stock,
       product:products!product_variants_product_id_fkey!inner (
         id, name, is_active, is_trending, decant_stock_ml, gender
       )`
    )
    .in("product_type", [...DECANT_LIKE_TYPES])
    .eq("is_active", true)
    .eq("product.is_active", true)
    .limit(DECANT_VARIANT_CAP);

  if (error) {
    console.error("fetchDecantVariantRows failed:", error.message);
    return null;
  }
  const rows = (data as unknown as DecantVariantRow[]) ?? [];
  if (rows.length >= DECANT_VARIANT_CAP) {
    console.warn(`fetchDecantVariantRows hit the ${DECANT_VARIANT_CAP}-row cap; raise it.`);
  }
  return rows;
}

/**
 * Perfume pools of the combos among the rows (one lookup, only when there are
 * combos). Hidden perfumes are included: only their liquid counts.
 */
async function comboPools(
  rows: readonly DecantVariantRow[]
): Promise<Map<string, ComboComponentStock[]>> {
  const ids = rows.filter((r) => r.product_type === "decant_combo").map((r) => r.product_id);
  const pools = new Map<string, ComboComponentStock[]>();
  if (ids.length === 0) return pools;
  for (const [productId, items] of await fetchComboItems(ids)) {
    pools.set(productId, toComboComponents(items));
  }
  return pools;
}

/** Ids of products associated with a commercial category (Árabe, Nicho, …). */
async function fetchCategoryProductIds(categoryId: string): Promise<Set<string> | null> {
  const { data, error } = await supabase
    .from("product_categories")
    .select("product_id")
    .eq("category_id", categoryId);

  if (error) {
    console.error("fetchCategoryProductIds failed:", error.message);
    return null;
  }
  return new Set(((data ?? []) as { product_id: string }[]).map((r) => r.product_id));
}

/** Apply search + category to the eligible listings. `null` = a lookup failed. */
async function applyDecantFilters(
  listings: DecantListing[],
  filters: DecantCatalogFilters
): Promise<DecantListing[] | null> {
  let next = listings;

  if (filters.query) {
    const searchIds = await resolveSearchIds(filters.query);
    const allowed = new Set(searchIds ?? []);
    next = next.filter((listing) => allowed.has(listing.productId));
  }

  if (filters.category && next.length > 0) {
    const categoryFilter = await resolveCategoryFilter(filters.category);
    if (categoryFilter?.kind === "gender") {
      // Same compatibility rule as /products: products.gender is the source.
      const genders = new Set<string>(categoryFilter.genders);
      next = next.filter((listing) => listing.gender !== null && genders.has(listing.gender));
    } else if (categoryFilter?.kind === "category") {
      const ids = await fetchCategoryProductIds(categoryFilter.categoryId);
      if (ids === null) return null;
      next = next.filter((listing) => ids.has(listing.productId));
    }
  }

  return next;
}

/**
 * One page of the decants catalogue: only products with a decant that can be
 * poured right now, filtered by name search and category, ordered by the
 * chosen sort (price = cheapest pourable decant). Same result shape as
 * `getCatalogPage`, so the grid, count line and pagination are shared.
 *
 * Wrapped in React `cache` (primitive args) so `generateMetadata` and the page
 * body share one round-trip per request. Never throws.
 */
export const getDecantCatalogPage = cache(
  async (
    page: number,
    query: string | undefined,
    category: string | undefined,
    orderBy: DecantCatalogFilters["orderBy"],
    pageSize: number = PRODUCTS_PAGE_SIZE
  ): Promise<CatalogPageResult> => {
    const rows = await fetchDecantVariantRows();
    if (!rows) return EMPTY(pageSize);

    const filtered = await applyDecantFilters(buildDecantListings(rows, await comboPools(rows)), {
      query,
      category,
      orderBy,
    });
    if (!filtered || filtered.length === 0) return EMPTY(pageSize);

    const orderedIds = sortDecantListings(filtered, orderBy).map((l) => l.productId);
    const { pageIds, currentPage, totalPages } = paginateIds(orderedIds, page, pageSize);
    const products = await getCatalogCardsByIds(pageIds);

    return {
      products,
      totalProducts: orderedIds.length,
      currentPage,
      totalPages,
      hasNextPage: currentPage < totalPages,
      hasPreviousPage: currentPage > 1,
      pageSize,
    };
  }
);

/** Object-argument convenience wrapper around the cached function. */
export function getDecantCatalog(
  page: number,
  filters: DecantCatalogFilters = {}
): Promise<CatalogPageResult> {
  return getDecantCatalogPage(page, filters.query, filters.category, filters.orderBy);
}
