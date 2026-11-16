import ProductGrid from "@/components/catalog/ProductGrid";
import CatalogPagination from "@/components/catalog/CatalogPagination";
import CatalogEmptyState from "@/components/catalog/CatalogEmptyState";
import type { CatalogPageResult } from "@/types/productFilter";
import type { ProductCardView } from "@/components/product/ProductCard";

interface CatalogResultsProps {
  result: CatalogPageResult;
  /** Whether narrowing filters are active (changes the empty-state copy). */
  filtered: boolean;
  /** How the cards present each product (see ProductCard). */
  view?: ProductCardView;
  /**
   * Navigation to the sibling catalogue (/products <-> /decants), drawn at the
   * end of the result-count row so it costs no extra row of its own. It stays
   * visible when the listing is empty.
   */
  switchLink?: React.ReactNode;
}

/**
 * The result count, grid and pagination — shared by /products and the curated
 * landing pages so the three listings can never drift apart. Server component.
 */
export default function CatalogResults({
  result,
  filtered,
  view,
  switchLink,
}: CatalogResultsProps) {
  if (result.products.length === 0) {
    return (
      <>
        {switchLink && <div className="mt-10 flex justify-end">{switchLink}</div>}
        <CatalogEmptyState filtered={filtered} />
      </>
    );
  }

  const from = (result.currentPage - 1) * result.pageSize + 1;
  const to = Math.min(result.currentPage * result.pageSize, result.totalProducts);

  return (
    <>
      {/* Result count doubles as the rule that closes the toolbar and
          opens the grid, so the page has one seam here instead of two. */}
      <div className="mb-8 mt-10 flex items-center gap-5">
        <p className="shrink-0 text-[10px] uppercase tracking-[0.24em] text-krov-dust">
          {from}–{to} de {result.totalProducts}
        </p>
        <span aria-hidden className="krov-rule h-px flex-1" />
        {switchLink}
      </div>

      <ProductGrid products={result.products} view={view} />

      <CatalogPagination
        currentPage={result.currentPage}
        totalPages={result.totalPages}
        hasNextPage={result.hasNextPage}
        hasPreviousPage={result.hasPreviousPage}
      />
    </>
  );
}
