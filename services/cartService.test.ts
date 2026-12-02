import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Rebuilding a signed-in cart from `cart_items` must cap each line at the units
 * a product page would offer. The raw `stock` column is 0 for decants and
 * combos; copying it made "+" dead and re-adding the item zero the line.
 */

const db = vi.hoisted(() => ({
  rows: [] as unknown[],
  comboRows: [] as unknown[],
  rpcCalls: [] as string[][],
  rpcFails: false,
  offerCalls: [] as string[][],
  offerRows: [] as unknown[],
}));

vi.mock("@/lib/supabase/client", () => ({
  supabase: {
    from: vi.fn(() => ({
      select: vi.fn(() => ({
        eq: vi.fn(async () => ({ data: db.rows, error: null })),
      })),
    })),
    rpc: vi.fn(async (name: string, args: { p_combo_product_ids?: string[]; p_variant_ids?: string[] }) => {
      if (name === "get_supplier_offers") {
        db.offerCalls.push(args.p_variant_ids ?? []);
        return { data: db.offerRows, error: null };
      }
      db.rpcCalls.push(args.p_combo_product_ids ?? []);
      return db.rpcFails
        ? { data: null, error: { message: "boom" } }
        : { data: db.comboRows, error: null };
    }),
  },
}));

import { fetchCartFromDB } from "./cartService";

function cartRow(
  variantId: string,
  productType: string,
  sizeMl: number,
  opts: { stock?: number; pool?: number | null; productId?: string; quantity?: number } = {}
) {
  return {
    quantity: opts.quantity ?? 1,
    variant: {
      id: variantId,
      price: 9_000,
      offer_price: null,
      is_on_offer: false,
      stock: opts.stock ?? 0,
      size_ml: sizeMl,
      product_type: productType,
      product: {
        id: opts.productId ?? `p-${variantId}`,
        name: `Product ${variantId}`,
        decant_stock_ml: opts.pool ?? null,
        product_images: [{ url: "/img.webp" }],
      },
    },
  };
}

function perfume(combo: string, source: string, pool: number | string, position = 1) {
  return {
    combo_product_id: combo,
    source_product_id: source,
    position,
    name: source,
    brand_name: "Brand",
    slug: source,
    is_listed: true,
    decant_stock_ml: pool,
  };
}

beforeEach(() => {
  db.rows = [];
  db.comboRows = [];
  db.rpcCalls = [];
  db.rpcFails = false;
  db.offerCalls = [];
  db.offerRows = [];
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("fetchCartFromDB — line stock is sellable units", () => {
  it("a plain decant is capped by its product's pool, not the variant's 0 stock column", async () => {
    db.rows = [cartRow("dec5", "decant", 5, { stock: 0, pool: 32 })];
    const [line] = await fetchCartFromDB("u1");
    expect(line.stock).toBe(6);
  });

  it("a combo is capped by the perfume that runs out first", async () => {
    db.rows = [cartRow("combo3", "decant_combo", 3, { stock: 0, pool: 0, productId: "combo" })];
    db.comboRows = [perfume("combo", "eros", 100), perfume("combo", "aqua", "10", 2)];
    const [line] = await fetchCartFromDB("u1");
    expect(line.stock).toBe(3);
    expect(db.rpcCalls).toEqual([["combo"]]);
  });

  it("full-size bottles keep their own stock column", async () => {
    db.rows = [cartRow("bottle", "full_size", 100, { stock: 4 })];
    const [line] = await fetchCartFromDB("u1");
    expect(line.stock).toBe(4);
  });

  it("asks for combo perfumes only when the cart holds a combo", async () => {
    db.rows = [cartRow("dec5", "decant", 5, { pool: 50 }), cartRow("bottle", "full_size", 100, { stock: 2 })];
    await fetchCartFromDB("u1");
    expect(db.rpcCalls).toEqual([]);
  });

  it("a combo whose perfumes cannot be read gets 0 units (fail-closed), the rest are unaffected", async () => {
    db.rpcFails = true;
    db.rows = [
      cartRow("combo3", "decant_combo", 3, { productId: "combo" }),
      cartRow("dec5", "decant", 5, { pool: 20 }),
    ];
    const lines = await fetchCartFromDB("u1");
    expect(lines.map((l) => [l.variant_id, l.stock])).toEqual([
      ["combo3", 0],
      ["dec5", 4],
    ]);
  });

  it("keeps quantity, price and order; drops rows whose product is not visible", async () => {
    const hidden = { quantity: 1, variant: { ...cartRow("x", "decant", 5).variant, product: null } };
    db.rows = [cartRow("a", "decant", 5, { pool: 10, quantity: 2 }), hidden, cartRow("b", "full_size", 100, { stock: 1 })];
    const lines = await fetchCartFromDB("u1");
    expect(lines.map((l) => [l.variant_id, l.quantity, l.price])).toEqual([
      ["a", 2, 9_000],
      ["b", 1, 9_000],
    ]);
  });
});

describe("fetchCartFromDB — supplier-backed units", () => {
  it("adds database-computed supplier units to a bottle's cap and records them", async () => {
    db.rows = [cartRow("bottle", "full_size", 100, { stock: 1 })];
    db.offerRows = [{ variant_id: "bottle", sellable_units: 2, delivery_note: null }];
    const [line] = await fetchCartFromDB("u1");
    expect(line.stock).toBe(3);
    expect(line.supplier_units).toBe(2);
  });

  it("a supplier-only bottle (stock 0) can stay in the cart", async () => {
    db.rows = [cartRow("bottle", "full_size", 100, { stock: 0 })];
    db.offerRows = [{ variant_id: "bottle", sellable_units: 1, delivery_note: null }];
    const [line] = await fetchCartFromDB("u1");
    expect(line.stock).toBe(1);
    expect(line.supplier_units).toBe(1);
  });

  it("never asks for supplier stock of decants or combos", async () => {
    db.rows = [cartRow("dec5", "decant", 5, { pool: 50 }), cartRow("bottle", "full_size", 100, { stock: 2 })];
    await fetchCartFromDB("u1");
    expect(db.offerCalls).toEqual([["bottle"]]);
  });

  it("ignores a supplier answer for a decant even if one came back", async () => {
    db.rows = [cartRow("dec5", "decant", 5, { pool: 10 })];
    db.offerRows = [{ variant_id: "dec5", sellable_units: 5, delivery_note: null }];
    const [line] = await fetchCartFromDB("u1");
    expect(line.stock).toBe(2);
    expect(line.supplier_units).toBe(0);
  });
});
