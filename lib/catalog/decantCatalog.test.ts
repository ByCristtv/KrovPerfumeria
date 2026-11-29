import { describe, expect, it } from "vitest";
import {
  buildDecantListings,
  paginateIds,
  sortDecantListings,
  type DecantListing,
  type DecantVariantRow,
} from "./decantCatalog";

function row(
  productId: string,
  sizeMl: number,
  price: number,
  opts: {
    pool?: number | null;
    offer?: number | null;
    onOffer?: boolean;
    active?: boolean;
    trending?: boolean;
    name?: string;
    gender?: "masculine" | "feminine" | "unisex";
  } = {}
): DecantVariantRow {
  return {
    product_id: productId,
    price,
    offer_price: opts.offer ?? null,
    is_on_offer: opts.onOffer ?? false,
    size_ml: sizeMl,
    stock: 0,
    product: {
      id: productId,
      name: opts.name ?? productId,
      is_active: opts.active ?? true,
      is_trending: opts.trending ?? false,
      decant_stock_ml: opts.pool === undefined ? 100 : opts.pool,
      gender: opts.gender ?? "unisex",
    },
  };
}

describe("buildDecantListings — who belongs to /decants", () => {
  it("lists a product with at least one decant the pool can pour", () => {
    const listings = buildDecantListings([row("a", 5, 3000, { pool: 5 })]);
    expect(listings.map((l) => l.productId)).toEqual(["a"]);
  });

  it("drops a product whose pool cannot fill any of its decants", () => {
    // 4 ml left: neither the 5 ml nor the 10 ml can be poured.
    const listings = buildDecantListings([
      row("empty", 5, 3000, { pool: 4 }),
      row("empty", 10, 5000, { pool: 4 }),
      row("zero", 5, 3000, { pool: 0 }),
      row("null-pool", 5, 3000, { pool: null }),
    ]);
    expect(listings).toEqual([]);
  });

  it("drops inactive parents even if the query returned them", () => {
    expect(buildDecantListings([row("off", 5, 3000, { active: false })])).toEqual([]);
  });

  it("prices the product by its CHEAPEST POURABLE decant at the charged price", () => {
    const listings = buildDecantListings([
      // 3 ml is cheapest but cannot be poured from a 2 ml pool... no: pool 8.
      row("p", 3, 2000, { pool: 8 }),
      row("p", 10, 6000, { pool: 8 }), // not pourable (8 < 10) — ignored
      row("p", 5, 3500, { pool: 8, offer: 1800, onOffer: true }), // offer applies
    ]);
    expect(listings).toHaveLength(1);
    expect(listings[0].fromPrice).toBe(1800);
  });

  it("ignores an offer price whose offer is switched off", () => {
    const [listing] = buildDecantListings([row("p", 5, 3500, { offer: 1000, onOffer: false })]);
    expect(listing.fromPrice).toBe(3500);
  });

  it("keeps a pourable product with no valid price, priced as null", () => {
    const [listing] = buildDecantListings([row("p", 5, 0)]);
    expect(listing.productId).toBe("p");
    expect(listing.fromPrice).toBeNull();
  });
});

function listing(id: string, fromPrice: number | null, extra: Partial<DecantListing> = {}): DecantListing {
  return { productId: id, name: id, gender: "unisex", isTrending: false, fromPrice, ...extra };
}

describe("sortDecantListings", () => {
  const items = [
    listing("b", 3000, { name: "Bravo" }),
    listing("a", 1500, { name: "alfa" }),
    listing("c", null, { name: "Charlie" }),
    listing("d", 2000, { name: "Delta", isTrending: true }),
  ];

  it("price ascending uses the decant price and puts missing prices last", () => {
    expect(sortDecantListings(items, "price_asc").map((l) => l.productId)).toEqual(["a", "d", "b", "c"]);
  });

  it("price descending still puts missing prices last", () => {
    expect(sortDecantListings(items, "price_desc").map((l) => l.productId)).toEqual(["b", "d", "a", "c"]);
  });

  it("name sorts are case- and accent-insensitive", () => {
    expect(sortDecantListings(items, "name_asc").map((l) => l.name)).toEqual(["alfa", "Bravo", "Charlie", "Delta"]);
    expect(sortDecantListings(items, "name_desc").map((l) => l.name)).toEqual(["Delta", "Charlie", "Bravo", "alfa"]);
  });

  it("default order: trending first, then the cheapest decant", () => {
    expect(sortDecantListings(items).map((l) => l.productId)).toEqual(["d", "a", "b", "c"]);
  });

  it("ties are broken deterministically by name then id", () => {
    const tied = [listing("y", 1000, { name: "Same" }), listing("x", 1000, { name: "Same" })];
    expect(sortDecantListings(tied, "price_asc").map((l) => l.productId)).toEqual(["x", "y"]);
  });

  it("never mutates its input", () => {
    const copy = [...items];
    sortDecantListings(items, "name_desc");
    expect(items).toEqual(copy);
  });
});

describe("paginateIds", () => {
  const ids = Array.from({ length: 45 }, (_, i) => `p${i + 1}`);

  it("slices the requested page", () => {
    expect(paginateIds(ids, 2, 20)).toEqual({
      pageIds: ids.slice(20, 40),
      currentPage: 2,
      totalPages: 3,
    });
  });

  it("clamps a page past the end to the last page", () => {
    const result = paginateIds(ids, 99, 20);
    expect(result.currentPage).toBe(3);
    expect(result.pageIds).toEqual(ids.slice(40));
  });

  it("an empty list is one empty page", () => {
    expect(paginateIds([], 1, 20)).toEqual({ pageIds: [], currentPage: 1, totalPages: 1 });
  });
});

describe("buildDecantListings — decant combos", () => {
  const combo = (productId: string, sizeMl: number, price: number, opts: Parameters<typeof row>[3] = {}) => ({
    ...row(productId, sizeMl, price, { pool: 0, ...opts }), // the combo product's own pool is irrelevant
    product_type: "decant_combo" as const,
  });

  it("lists a combo whose every perfume can pour one unit, priced like any decant", () => {
    const pools = new Map([["combo", [{ pool_ml: 50 }, { pool_ml: 5 }]]]);
    const listings = buildDecantListings([combo("combo", 5, 9000), combo("combo", 10, 16000)], pools);
    expect(listings).toEqual([
      { productId: "combo", name: "combo", gender: "unisex", isTrending: false, fromPrice: 9000 },
    ]);
  });

  it("drops a combo when ONE perfume is short, or when its perfumes are unknown", () => {
    const short = new Map([["combo", [{ pool_ml: 50 }, { pool_ml: 4 }]]]);
    expect(buildDecantListings([combo("combo", 5, 9000)], short)).toEqual([]);
    expect(buildDecantListings([combo("combo", 5, 9000)])).toEqual([]);
  });

  it("never reads a combo through its own product pool", () => {
    const listings = buildDecantListings([combo("combo", 5, 9000, { pool: 500 })], new Map([["combo", []]]));
    expect(listings).toEqual([]);
  });
});
