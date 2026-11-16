import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { CatalogPageResult } from "@/types/productFilter";
import type { ProductCardData } from "@/types/product";

const h = vi.hoisted(() => ({ gridView: [] as (string | undefined)[] }));

// Layout only: the grid, its cards and the pagination are tested on their own.
vi.mock("@/components/catalog/ProductGrid", () => ({
  default: ({ view }: { view?: string }) => {
    h.gridView.push(view);
    return <div data-testid="grid" />;
  },
}));
vi.mock("@/components/catalog/CatalogPagination", () => ({ default: () => null }));

import CatalogResults from "./CatalogResults";
import CatalogSwitchLink from "./CatalogSwitchLink";

const product = { id: "p1" } as ProductCardData;

const result = (products: ProductCardData[]): CatalogPageResult => ({
  products,
  totalProducts: products.length,
  currentPage: 1,
  totalPages: products.length ? 1 : 0,
  hasNextPage: false,
  hasPreviousPage: false,
  pageSize: 20,
});

describe("CatalogResults - sibling catalogue link", () => {
  it("draws the link in the result-count row, not in a row of its own", () => {
    render(
      <CatalogResults
        result={result([product])}
        filtered={false}
        switchLink={<CatalogSwitchLink href="/decants" label="Ver decants" />}
      />
    );

    const link = screen.getByRole("link", { name: "Ver decants" });
    expect(link).toHaveAttribute("href", "/decants");
    expect(link.parentElement).toHaveTextContent("1–1 de 1");
  });

  it("keeps the link visible when the listing is empty", () => {
    render(
      <CatalogResults
        result={result([])}
        filtered
        switchLink={<CatalogSwitchLink href="/products" label="Ver Perfumes" />}
      />
    );
    expect(screen.getByRole("link", { name: "Ver Perfumes" })).toHaveAttribute(
      "href",
      "/products"
    );
  });

  it("passes the card view down to the grid", () => {
    h.gridView.length = 0;
    render(<CatalogResults result={result([product])} filtered={false} view="decants" />);
    expect(h.gridView).toEqual(["decants"]);
  });

  it("the link keeps a 44px touch target", () => {
    render(<CatalogSwitchLink href="/decants" label="Ver decants" />);
    expect(screen.getByRole("link", { name: "Ver decants" }).className).toContain("min-h-11");
  });
});
