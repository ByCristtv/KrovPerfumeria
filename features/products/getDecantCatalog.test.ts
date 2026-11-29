import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * In-memory PostgREST fake, just big enough for the decants catalogue.
 *   · eq / in on a top-level column              → compared on the row
 *   · dotted eq on an embedded OBJECT (product.x) → compared on it (`!inner`)
 *   · dotted eq on an embedded ARRAY (variants.x) → ignored (embed pruning only)
 *   · rpc("search_products")                     → name substring match
 *   · rpc("get_combo_components")                → rows from tables.combo_components
 * Every call is recorded so the tests can also assert what was NOT queried.
 */
const db = vi.hoisted(() => ({
  tables: {} as Record<string, Record<string, unknown>[]>,
  calls: [] as { table: string; method: string; args: unknown[] }[],
}));

vi.mock("@/lib/supabase/client", () => {
  function query(table: string) {
    const filters: ((row: Record<string, unknown>) => boolean)[] = [];
    const record = (method: string, args: unknown[]) => db.calls.push({ table, method, args });

    const read = (row: Record<string, unknown>, col: string): { skip: boolean; value?: unknown } => {
      if (!col.includes(".")) return { skip: false, value: row[col] };
      const [head, tail] = col.split(".");
      const embedded = row[head];
      if (Array.isArray(embedded) || embedded == null) return { skip: true };
      return { skip: false, value: (embedded as Record<string, unknown>)[tail] };
    };

    const builder: Record<string, unknown> = {
      select: (...args: unknown[]) => (record("select", args), builder),
      order: (...args: unknown[]) => (record("order", args), builder),
      limit: (...args: unknown[]) => (record("limit", args), builder),
      range: (...args: unknown[]) => (record("range", args), builder),
      eq: (col: string, value: unknown) => {
        record("eq", [col, value]);
        filters.push((row) => {
          const r = read(row, col);
          return r.skip || r.value === value;
        });
        return builder;
      },
      in: (col: string, values: unknown[]) => {
        record("in", [col, values]);
        filters.push((row) => {
          const r = read(row, col);
          return r.skip || values.includes(r.value);
        });
        return builder;
      },
      then: (resolve: (value: unknown) => unknown) => {
        const rows = (db.tables[table] ?? []).filter((row) => filters.every((f) => f(row)));
        return resolve({ data: rows, error: null, count: rows.length });
      },
    };
    return builder;
  }

  return {
    supabase: {
      from: (table: string) => {
        db.calls.push({ table, method: "from", args: [] });
        return query(table);
      },
      rpc: vi.fn(async (name: string, args: { p_query: string; p_combo_product_ids: string[] }) => {
        db.calls.push({ table: "rpc", method: name, args: [args] });
        if (name === "get_combo_components") {
          const rows = (db.tables.combo_components ?? []).filter((r) =>
            args.p_combo_product_ids.includes(r.combo_product_id as string)
          );
          return { data: rows, error: null };
        }
        const hits = (db.tables.products ?? []).filter((p) =>
          String(p.name).toLowerCase().includes(args.p_query.toLowerCase())
        );
        return { data: hits.map((p) => ({ id: p.id })), error: null };
      }),
    },
  };
});

import { getDecantCatalog } from "./getDecantCatalog";
import { getCatalogPage } from "./getProducts";

type Gender = "masculine" | "feminine" | "unisex";

function product(id: string, opts: { pool: number; gender?: Gender; trending?: boolean; active?: boolean }) {
  return {
    id,
    name: id,
    slug: id,
    gender: opts.gender ?? "unisex",
    is_active: opts.active ?? true,
    is_trending: opts.trending ?? false,
    decant_stock_ml: opts.pool,
    categories: [],
    variants: [],
    product_images: [],
  };
}

function decant(productId: string, size: number, price: number, extra: Record<string, unknown> = {}) {
  const parent = db.tables.products.find((p) => p.id === productId)!;
  return {
    product_id: productId,
    product_type: "decant",
    is_active: true,
    size_ml: size,
    price,
    offer_price: null,
    is_on_offer: false,
    stock: 0,
    product: {
      id: productId,
      name: parent.name,
      is_active: parent.is_active,
      is_trending: parent.is_trending,
      decant_stock_ml: parent.decant_stock_ml,
      gender: parent.gender,
    },
    ...extra,
  };
}

function seed() {
  db.tables = {
    products: [
      product("amber", { pool: 50, gender: "feminine" }),
      product("cedar", { pool: 30, gender: "masculine", trending: true }),
      product("dry", { pool: 2 }), // decants exist, pool cannot pour any
      product("bottle-only", { pool: 0 }), // no decant variants at all
      product("oud", { pool: 100, gender: "unisex" }),
    ],
    categories: [
      { id: "cat-hombre", slug: "hombre" },
      { id: "cat-mujer", slug: "mujer" },
      { id: "cat-unisex", slug: "unisex" },
    ],
    product_categories: [{ product_id: "oud", category_id: "cat-arabe" }],
  };
  db.tables.product_variants = [
    decant("amber", 5, 4000),
    decant("amber", 10, 7000),
    decant("cedar", 5, 2500),
    decant("dry", 5, 1000),
    decant("oud", 3, 9000),
    decant("oud", 5, 9900, { is_on_offer: true, offer_price: 1500 }),
  ];
  db.calls = [];
}

const ids = async (filters = {}, page = 1) =>
  (await getDecantCatalog(page, filters)).products.map((p) => p.id);

beforeEach(seed);

describe("getDecantCatalog", () => {
  it("lists only products with a decant the pool can pour", async () => {
    const result = await getDecantCatalog(1);
    expect(result.totalProducts).toBe(3);
    expect(result.products.map((p) => p.id).sort()).toEqual(["amber", "cedar", "oud"]);
  });

  it("default order: trending first, then cheapest pourable decant (offers count)", async () => {
    expect(await ids()).toEqual(["cedar", "oud", "amber"]);
  });

  it("price sorts use the decant price, not the bottle", async () => {
    expect(await ids({ orderBy: "price_asc" })).toEqual(["oud", "cedar", "amber"]);
    expect(await ids({ orderBy: "price_desc" })).toEqual(["amber", "cedar", "oud"]);
  });

  it("name sorts", async () => {
    expect(await ids({ orderBy: "name_desc" })).toEqual(["oud", "cedar", "amber"]);
  });

  it("search narrows within decant-eligible products only", async () => {
    expect(await ids({ query: "d" })).toEqual(["cedar", "oud"]); // "dry" matches but cannot pour
  });

  it("a gender category filters on products.gender (Hombre includes Unisex)", async () => {
    expect((await ids({ category: "cat-hombre" })).sort()).toEqual(["cedar", "oud"]);
    expect(await ids({ category: "cat-mujer" })).toEqual(["oud", "amber"]);
  });

  it("a commercial category filters by its association rows", async () => {
    expect(await ids({ category: "cat-arabe" })).toEqual(["oud"]);
  });

  it("paginates and clamps past the end", async () => {
    const result = await getDecantCatalog(9, {});
    expect(result.currentPage).toBe(1);
    expect(result.totalPages).toBe(1);
  });

  it("a search matching nothing eligible is an empty page, not an error", async () => {
    const result = await getDecantCatalog(1, { query: "dry" });
    expect(result.totalProducts).toBe(0);
    expect(result.products).toEqual([]);
  });

  it("never applies type/offer/wholesale filters (it cannot even receive them)", async () => {
    await getDecantCatalog(1, { query: "o", category: "cat-unisex", orderBy: "name_asc" });
    const columns = db.calls.filter((c) => c.method === "eq" || c.method === "in").map((c) => c.args[0]);
    expect(columns).not.toContain("is_on_offer");
    expect(columns).not.toContain("featured_variant.is_wholesale_enabled");
    // product_type is only ever restricted to the decant-like types.
    const typeFilters = db.calls.filter((c) => c.args[0] === "product_type");
    expect(typeFilters.length).toBeGreaterThan(0);
    for (const c of typeFilters) {
      const values = c.method === "in" ? (c.args[1] as string[]) : [c.args[1] as string];
      expect(values.every((v) => v === "decant" || v === "decant_combo")).toBe(true);
    }
  });

  it("makes no combo lookup when there are no combos", async () => {
    await getDecantCatalog(1);
    expect(db.calls.some((c) => c.method === "get_combo_components")).toBe(false);
  });
});

describe("decant combos in /decants", () => {
  function seedCombo(pools: { visible: number; hidden: number }) {
    db.tables.products.push(product("combo", { pool: 0 }));
    db.tables.product_variants.push(
      { ...decant("combo", 5, 9000), product_type: "decant_combo" },
      { ...decant("combo", 10, 1000), product_type: "decant_combo" }
    );
    // One perfume of the combo is HIDDEN from the catalog: it is not in
    // `products` for visitors at all, only the RPC can see its pool.
    db.tables.combo_components = [
      { combo_product_id: "combo", source_product_id: "amber", position: 0, name: "amber", brand_name: null, slug: "amber", is_listed: true, decant_stock_ml: pools.visible },
      { combo_product_id: "combo", source_product_id: "ghost", position: 1, name: "ghost", brand_name: null, slug: "ghost", is_listed: false, decant_stock_ml: pools.hidden },
    ];
  }

  it("lists a combo by its perfumes' liquid, hidden perfume included, priced by its cheapest POURABLE size", async () => {
    seedCombo({ visible: 50, hidden: 7 }); // 5 ml pours, 10 ml does not
    const result = await getDecantCatalog(1, { orderBy: "price_asc" });
    expect(result.products.map((p) => p.id)).toContain("combo");
    // Cheapest POURABLE combo is the 5 ml at 9000 (the 1000 one cannot be poured).
    expect(result.products.map((p) => p.id)).toEqual(["oud", "cedar", "amber", "combo"]);
    const card = result.products.find((p) => p.id === "combo")!;
    expect(card.variants?.every((v) => (v.combo_components?.length ?? 0) === 2)).toBe(true);
  });

  it("drops the combo when one perfume (even a hidden one) cannot fill a unit", async () => {
    seedCombo({ visible: 50, hidden: 4 });
    expect(await ids()).not.toContain("combo");
  });
});

describe("the full catalogue is unaffected", () => {
  it("/products still lists every active product, decant pools irrelevant", async () => {
    const result = await getCatalogPage(1, {});
    expect(result.products.map((p) => p.id).sort()).toEqual(["amber", "bottle-only", "cedar", "dry", "oud"]);
  });
});
