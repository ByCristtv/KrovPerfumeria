import { describe, expect, it } from "vitest";
import {
  hasActiveDecantFilters,
  isDecantCatalogFilteredView,
  parseDecantCatalogFilters,
} from "./decantCatalogParams";
import { parseCatalogFilters } from "./catalogParams";

describe("parseDecantCatalogFilters", () => {
  it("reads search, category and sort", () => {
    expect(parseDecantCatalogFilters({ q: " khamrah ", category: "cat-1", sort: "price_desc" })).toEqual({
      query: "khamrah",
      category: "cat-1",
      orderBy: "price_desc",
    });
  });

  it("DROPS the full catalogue's type, offer and wholesale params", () => {
    const filters = parseDecantCatalogFilters({ type: "set", offer: "1", wholesale: "1" });
    expect(filters).toEqual({ query: undefined, category: undefined, orderBy: undefined });
    expect(Object.keys(filters).sort()).toEqual(["category", "orderBy", "query"]);
  });

  it("rejects unknown sort values like the main catalogue does", () => {
    expect(parseDecantCatalogFilters({ sort: "random" }).orderBy).toBeUndefined();
  });

  it("does not change how /products parses the same URL", () => {
    expect(parseCatalogFilters({ type: "set", offer: "1" })).toMatchObject({
      productType: "set",
      onOffer: true,
    });
  });
});

describe("decant filter predicates", () => {
  it("a sort alone is a filtered VIEW (noindex) but not a narrowing filter", () => {
    expect(isDecantCatalogFilteredView({ orderBy: "name_asc" })).toBe(true);
    expect(hasActiveDecantFilters({ orderBy: "name_asc" })).toBe(false);
  });

  it("search and category narrow", () => {
    expect(hasActiveDecantFilters({ query: "x" })).toBe(true);
    expect(hasActiveDecantFilters({ category: "c" })).toBe(true);
    expect(isDecantCatalogFilteredView({})).toBe(false);
  });
});
