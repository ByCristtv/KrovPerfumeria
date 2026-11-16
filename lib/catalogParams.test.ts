import { describe, expect, it } from "vitest";
import { CATALOG_TYPE_VALUES, hasActiveFilters, parseCatalogFilters } from "./catalogParams";

describe("parseCatalogFilters - product type", () => {
  it("accepts the catalogue's own types", () => {
    expect(parseCatalogFilters({ type: "full_size" }).productType).toBe("full_size");
    expect(parseCatalogFilters({ type: "set" }).productType).toBe("set");
  });

  it("ignores type=decant: decants are their own catalogue (/decants)", () => {
    const filters = parseCatalogFilters({ type: "decant", category: "cat-1" });
    expect(filters.productType).toBeUndefined();
    // The rest of the URL still applies.
    expect(filters.category).toBe("cat-1");
    expect(hasActiveFilters(parseCatalogFilters({ type: "decant" }))).toBe(false);
  });

  it("ignores unknown types", () => {
    expect(parseCatalogFilters({ type: "bogus" }).productType).toBeUndefined();
  });

  it("the allow-list has no decant entry", () => {
    expect(CATALOG_TYPE_VALUES).toEqual(["full_size", "set"]);
  });
});
