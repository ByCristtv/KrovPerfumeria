import { CATALOG_PARAM, parseCatalogFilters, type RawSearchParams } from "@/lib/catalogParams";
import type { ProductOrderBy } from "@/types/productFilter";

/**
 * URL -> state for the decants catalogue (/decants).
 *
 * The decants catalogue honours exactly three controls: a name search, a
 * category and a sort. The full catalogue's other params — `type` (bottle /
 * set), `offer` and `wholesale` — make no sense for decants and could produce
 * contradictory views ("sets, as decants"), so they are DROPPED here, not just
 * hidden in the toolbar: whatever a URL carries, the query never sees them.
 *
 * Param names and value rules are the main catalogue's (`parseCatalogFilters`),
 * so a link can move between the two catalogues without translation.
 */
export interface DecantCatalogFilters {
  query?: string;
  category?: string;
  orderBy?: ProductOrderBy;
}

/** Params the decants catalogue reads. Anything else in the URL is ignored. */
export const DECANT_CATALOG_PARAMS = [
  CATALOG_PARAM.query,
  CATALOG_PARAM.category,
  CATALOG_PARAM.sort,
] as const;

export function parseDecantCatalogFilters(params: RawSearchParams): DecantCatalogFilters {
  const { query, category, orderBy } = parseCatalogFilters(params);
  return { query, category, orderBy };
}

/** Narrowing (search / category) or re-ordering (sort) — the view is not the canonical listing. */
export function isDecantCatalogFilteredView(filters: DecantCatalogFilters): boolean {
  return Boolean(filters.query || filters.category || filters.orderBy);
}

/** Narrowing only — drives the empty-state copy ("no matches" vs "nothing yet"). */
export function hasActiveDecantFilters(filters: DecantCatalogFilters): boolean {
  return Boolean(filters.query || filters.category);
}
