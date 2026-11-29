import { beforeEach, describe, expect, it, vi } from "vitest";

const rpc = vi.hoisted(() => ({
  calls: [] as { name: string; ids: string[] }[],
  rows: [] as { combo_product_id: string }[],
  failFor: null as string | null,
}));

vi.mock("@/lib/supabase/client", () => ({
  supabase: {
    rpc: vi.fn(async (name: string, args: { p_combo_product_ids: string[] }) => {
      rpc.calls.push({ name, ids: args.p_combo_product_ids });
      if (rpc.failFor && args.p_combo_product_ids.includes(rpc.failFor)) {
        return { data: null, error: { message: "boom" } };
      }
      return {
        data: rpc.rows.filter((r) => args.p_combo_product_ids.includes(r.combo_product_id)),
        error: null,
      };
    }),
  },
}));

import { availableUnits } from "@/lib/stock";
import type { ProductCardData, ProductCardVariant, ProductDetailData, ProductVariant } from "@/types/product";
import {
  attachCombosToCard,
  attachCombosToDetail,
  comboProductIds,
  fetchComboItems,
  groupComboRows,
  withCardCombos,
  withComboStock,
  type ComboComponentRow,
} from "./components";

function row(combo: string, source: string, position: number, pool: number | string, extra: Partial<ComboComponentRow> = {}): ComboComponentRow {
  return {
    combo_product_id: combo,
    source_product_id: source,
    position,
    name: `Perfume ${source}`,
    brand_name: "Brand",
    slug: `perfume-${source}`,
    is_listed: true,
    decant_stock_ml: pool,
    ...extra,
  };
}

function cardVariant(id: string, type: ProductCardVariant["product_type"], size = 5): ProductCardVariant {
  return { id, price: 9000, offer_price: null, is_on_offer: false, stock: 0, size_ml: size, product_type: type };
}

function card(id: string, variants: ProductCardVariant[]): ProductCardData {
  return {
    id,
    name: id,
    slug: id,
    gender: "unisex",
    concentration: "EDP",
    brands: { name: "KROV" },
    decant_stock_ml: 0,
    featured_variant: variants[0] ?? null,
    variants,
    product_images: [],
  };
}

beforeEach(() => {
  rpc.calls = [];
  rpc.rows = [];
  rpc.failFor = null;
});

describe("groupComboRows", () => {
  it("groups by combo and orders by position, mapping the display fields", () => {
    const map = groupComboRows([
      row("c1", "b", 1, 40),
      row("c1", "a", 0, "12.5", { is_listed: false, brand_name: null }),
      row("c2", "z", 0, 9),
    ]);
    expect(map.get("c1")).toEqual([
      { productId: "a", name: "Perfume a", brand: null, slug: "perfume-a", isListed: false, poolMl: 12.5 },
      { productId: "b", name: "Perfume b", brand: "Brand", slug: "perfume-b", isListed: true, poolMl: 40 },
    ]);
    expect(map.get("c2")?.map((i) => i.productId)).toEqual(["z"]);
  });

  it("reads a corrupt pool as 0 ml, never as liquid", () => {
    const map = groupComboRows([row("c1", "a", 0, "not-a-number"), row("c1", "b", 1, null as unknown as number)]);
    expect(map.get("c1")?.map((i) => i.poolMl)).toEqual([0, 0]);
  });
});

describe("withComboStock", () => {
  const items = groupComboRows([row("c1", "a", 0, 23), row("c1", "b", 1, 100)]).get("c1");

  it("gives a combo variant its perfumes' pools, and availableUnits then works", () => {
    const v = withComboStock(cardVariant("v1", "decant_combo", 5), items);
    expect(v.combo_components).toEqual([{ pool_ml: 23 }, { pool_ml: 100 }]);
    expect(availableUnits(v, null)).toBe(4);
  });

  it("an unknown combo gets an EMPTY list -> 0 units (fail-closed)", () => {
    const v = withComboStock(cardVariant("v1", "decant_combo"), undefined);
    expect(v.combo_components).toEqual([]);
    expect(availableUnits(v, 1000)).toBe(0);
  });

  it("leaves every other variant untouched (same reference)", () => {
    for (const type of ["full_size", "decant", "set"] as const) {
      const v = cardVariant("v", type);
      expect(withComboStock(v, items)).toBe(v);
    }
  });
});

describe("comboProductIds", () => {
  it("finds combos through any variant list shape, once each", () => {
    expect(
      comboProductIds([
        card("bottle", [cardVariant("b1", "full_size")]),
        card("combo", [cardVariant("c5", "decant_combo"), cardVariant("c10", "decant_combo", 10)]),
        { id: "detail-combo", product_variants: [{ product_type: "decant_combo" }] },
        { id: "featured-only", featured_variant: { product_type: "decant_combo" } },
      ])
    ).toEqual(["combo", "detail-combo", "featured-only"]);
  });
});

describe("attachCombosToCard / attachCombosToDetail", () => {
  const byProduct = groupComboRows([row("combo", "a", 0, 30), row("combo", "b", 1, 12)]);

  it("attaches to the featured variant and to every variant of a card", () => {
    const out = attachCombosToCard(card("combo", [cardVariant("c5", "decant_combo"), cardVariant("c10", "decant_combo", 10)]), byProduct);
    expect(availableUnits(out.featured_variant!, out.decant_stock_ml)).toBe(2);
    expect(out.variants!.map((v) => availableUnits(v, out.decant_stock_ml))).toEqual([2, 1]);
  });

  it("does not invent a variants list for cards that never had one (related products)", () => {
    const c = card("combo", [cardVariant("c5", "decant_combo")]);
    delete (c as Partial<ProductCardData>).variants;
    const out = attachCombosToCard(c, byProduct);
    expect("variants" in out).toBe(false);
    expect(out.featured_variant?.combo_components).toHaveLength(2);
  });

  it("detail: attaches stock AND the perfume list; non-combo products are returned as is", () => {
    const variants: ProductVariant[] = [{ ...cardVariant("c5", "decant_combo"), position: 0 }];
    const detail = { id: "combo", product_variants: variants } as unknown as ProductDetailData;
    const out = attachCombosToDetail(detail, byProduct);
    expect(out.combo_items?.map((i) => i.productId)).toEqual(["a", "b"]);
    expect(availableUnits(out.product_variants[0], 0)).toBe(2);

    const plain = { id: "plain", product_variants: [{ ...cardVariant("d5", "decant"), position: 0 }] } as unknown as ProductDetailData;
    expect(attachCombosToDetail(plain, byProduct)).toBe(plain);
  });

  it("detail of a combo with no known perfumes: empty list, unsellable", () => {
    const detail = { id: "ghost", product_variants: [{ ...cardVariant("g5", "decant_combo"), position: 0 }] } as unknown as ProductDetailData;
    const out = attachCombosToDetail(detail, byProduct);
    expect(out.combo_items).toEqual([]);
    expect(availableUnits(out.product_variants[0], 500)).toBe(0);
  });
});

describe("fetchComboItems / withCardCombos", () => {
  it("makes no round-trip when nothing is a combo", async () => {
    const cards = [card("bottle", [cardVariant("b1", "full_size")])];
    expect(await withCardCombos(cards)).toBe(cards);
    expect(await fetchComboItems([])).toEqual(new Map());
    expect(rpc.calls).toHaveLength(0);
  });

  it("one call for the page's combos (deduplicated), attached to the right cards", async () => {
    rpc.rows = [row("combo", "a", 0, 50), row("combo", "b", 1, 7)];
    const out = await withCardCombos([
      card("combo", [cardVariant("c5", "decant_combo")]),
      card("bottle", [cardVariant("b1", "full_size")]),
    ]);
    expect(rpc.calls).toEqual([{ name: "get_combo_components", ids: ["combo"] }]);
    expect(availableUnits(out[0].featured_variant!, 0)).toBe(1);
    expect(out[1].featured_variant?.combo_components).toBeUndefined();
  });

  it("chunks at the RPC's 500-id limit", async () => {
    const ids = Array.from({ length: 1201 }, (_, i) => `c${i}`);
    await fetchComboItems([...ids, ...ids]);
    expect(rpc.calls.map((c) => c.ids.length)).toEqual([500, 500, 201]);
  });

  it("a failed lookup leaves those combos unsellable instead of throwing", async () => {
    rpc.rows = [row("combo", "a", 0, 50), row("combo", "b", 1, 50)];
    rpc.failFor = "combo";
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const out = await withCardCombos([card("combo", [cardVariant("c5", "decant_combo")])]);
    expect(availableUnits(out[0].featured_variant!, 0)).toBe(0);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});
