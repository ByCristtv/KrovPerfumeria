import { describe, expect, it } from "vitest";
import {
  availableUnits,
  isDecantCombo,
  isDecantLike,
  isInStock,
  resolveAvailability,
  sellableUnits,
  supplierUnits,
  type SupplierAwareVariant,
} from "./stock";

function variant(overrides: Partial<SupplierAwareVariant> = {}): SupplierAwareVariant {
  return { product_type: "full_size", size_ml: 100, stock: 0, ...overrides };
}

describe("availableUnits / isInStock (unchanged physical-stock rules)", () => {
  it("returns a bottle's or set's own stock column", () => {
    expect(availableUnits(variant({ stock: 4 }), null)).toBe(4);
    expect(availableUnits(variant({ product_type: "set", stock: 2 }), 500)).toBe(2);
  });

  it("derives decant units from the shared pool, ignoring the variant's own stock", () => {
    const decant = variant({ product_type: "decant", size_ml: 5, stock: 0 });
    expect(availableUnits(decant, 23)).toBe(4);
    expect(availableUnits(decant, 4)).toBe(0);
    expect(availableUnits(decant, null)).toBe(0);
    expect(availableUnits(decant, undefined)).toBe(0);
  });

  it("is blind to supplier availability, so cart/checkout/SEO callers stay safe", () => {
    // The whole point of keeping these two untouched: a made-to-order variant
    // must read as NOT in stock to every caller that has not opted in.
    const madeToOrder = variant({ stock: 0, supplier_available: true });
    expect(availableUnits(madeToOrder, null)).toBe(0);
    expect(isInStock(madeToOrder, null)).toBe(false);
  });
});

describe("resolveAvailability: the three states", () => {
  it("in_stock when KROV owns units", () => {
    expect(resolveAvailability(variant({ stock: 3 }), null)).toEqual({
      status: "in_stock",
      units: 3,
      supplierUnits: 0,
      sellableUnits: 3,
      canAddToCart: true,
      canInquire: false,
    });
  });

  it("made_to_order when stock is 0 and the supplier is verified available", () => {
    expect(
      resolveAvailability(variant({ stock: 0, supplier_available: true }), null)
    ).toEqual({
      status: "made_to_order",
      units: 0,
      supplierUnits: 0,
      sellableUnits: 0,
      canAddToCart: false,
      canInquire: true,
    });
  });

  it("sold_out when stock is 0 and the supplier is not available", () => {
    expect(
      resolveAvailability(variant({ stock: 0, supplier_available: false }), null)
    ).toEqual({
      status: "sold_out",
      units: 0,
      supplierUnits: 0,
      sellableUnits: 0,
      canAddToCart: false,
      canInquire: false,
    });
  });

  it("treats sets exactly like bottles", () => {
    const set = (o: Partial<SupplierAwareVariant>) =>
      resolveAvailability(variant({ product_type: "set", ...o }), null).status;
    expect(set({ stock: 1 })).toBe("in_stock");
    expect(set({ stock: 0, supplier_available: true })).toBe("made_to_order");
    expect(set({ stock: 0, supplier_available: false })).toBe("sold_out");
  });
});

describe("resolveAvailability: physical stock takes precedence", () => {
  it("a variant that is also supplier-available is a normal in-stock sale", () => {
    const result = resolveAvailability(
      variant({ stock: 5, supplier_available: true }),
      null
    );
    expect(result.status).toBe("in_stock");
    expect(result.canAddToCart).toBe(true);
    expect(result.canInquire).toBe(false);
  });

  it("reports only KROV's own units, never anything from the supplier", () => {
    expect(
      resolveAvailability(variant({ stock: 2, supplier_available: true }), null).units
    ).toBe(2);
    expect(
      resolveAvailability(variant({ stock: 0, supplier_available: true }), null).units
    ).toBe(0);
  });

  it("flips to made_to_order when the last physical unit sells, without touching the flag", () => {
    const flagged = { supplier_available: true } as const;
    expect(resolveAvailability(variant({ stock: 1, ...flagged }), null).status).toBe("in_stock");
    expect(resolveAvailability(variant({ stock: 0, ...flagged }), null).status).toBe("made_to_order");
  });
});

describe("resolveAvailability: unverified data fails closed", () => {
  it.each([
    ["null", null],
    ["undefined (column not selected / legacy payload)", undefined],
  ])("supplier_available %s is NOT made-to-order", (_label, supplier_available) => {
    expect(
      resolveAvailability(variant({ stock: 0, supplier_available }), null).status
    ).toBe("sold_out");
  });

  it("is not made-to-order when the key is missing entirely", () => {
    const legacy: SupplierAwareVariant = {
      product_type: "full_size",
      size_ml: 100,
      stock: 0,
    };
    expect("supplier_available" in legacy).toBe(false);
    expect(resolveAvailability(legacy, null).status).toBe("sold_out");
  });

  it("accepts only the boolean true, not truthy look-alikes", () => {
    // Types forbid these, but a JSON payload or a bad cast can carry them.
    for (const bad of ["true", "t", 1, "yes", {}, []]) {
      const v = variant({
        stock: 0,
        supplier_available: bad as unknown as boolean,
      });
      expect(resolveAvailability(v, null).status).toBe("sold_out");
    }
  });

  it("does not treat corrupt stock as sellable", () => {
    for (const stock of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(resolveAvailability(variant({ stock }), null).status).not.toBe("in_stock");
    }
    // ...but a corrupt stock number does not hide a verified supplier flag either.
    expect(
      resolveAvailability(variant({ stock: -1, supplier_available: true }), null).status
    ).toBe("made_to_order");
  });
});

describe("resolveAvailability: decants never use supplier availability", () => {
  const decant = (o: Partial<SupplierAwareVariant> = {}) =>
    variant({ product_type: "decant", size_ml: 5, stock: 0, ...o });

  it("is in_stock while the pool can fill at least one unit", () => {
    const result = resolveAvailability(decant(), 12);
    expect(result.status).toBe("in_stock");
    expect(result.units).toBe(2);
    expect(result.canAddToCart).toBe(true);
  });

  it("is sold_out when the pool cannot fill one unit", () => {
    expect(resolveAvailability(decant(), 4).status).toBe("sold_out");
    expect(resolveAvailability(decant(), 0).status).toBe("sold_out");
    expect(resolveAvailability(decant(), null).status).toBe("sold_out");
    expect(resolveAvailability(decant(), undefined).status).toBe("sold_out");
  });

  it("stays sold_out with an empty pool even if a bad row carries supplier_available = true", () => {
    // The database forbids this state (chk_decant_not_supplier_available); the
    // UI must still never offer an inquiry for a decant.
    for (const pool of [0, 4, null, undefined]) {
      const result = resolveAvailability(decant({ supplier_available: true }), pool);
      expect(result.status).toBe("sold_out");
      expect(result.canInquire).toBe(false);
      expect(result.canAddToCart).toBe(false);
    }
  });

  it("is driven by the pool alone, whatever the flag says", () => {
    expect(resolveAvailability(decant({ supplier_available: true }), 10).status).toBe("in_stock");
    expect(resolveAvailability(decant({ supplier_available: false }), 10).status).toBe("in_stock");
  });

  it("does not let a made-to-order bottle's supplier flag leak to its decants", () => {
    const bottle = variant({ stock: 0, supplier_available: true });
    expect(resolveAvailability(bottle, 0).status).toBe("made_to_order");
    expect(resolveAvailability(decant(), 0).status).toBe("sold_out");
  });
});

describe("decant combos: units = the perfume that runs out first", () => {
  const combo = (
    components: SupplierAwareVariant["combo_components"],
    o: Partial<SupplierAwareVariant> = {}
  ) => variant({ product_type: "decant_combo", size_ml: 5, stock: 0, combo_components: components, ...o });

  it("is the minimum over perfumes of floor(pool / size)", () => {
    // 100/5 = 20, 23/5 = 4, 12/5 = 2 -> 2
    expect(availableUnits(combo([{ pool_ml: 100 }, { pool_ml: 23 }, { pool_ml: 12 }]), null)).toBe(2);
  });

  it("is 0 as soon as ONE perfume cannot fill a unit", () => {
    expect(availableUnits(combo([{ pool_ml: 100 }, { pool_ml: 4 }]), null)).toBe(0);
    expect(availableUnits(combo([{ pool_ml: 100 }, { pool_ml: 0 }]), null)).toBe(0);
    expect(availableUnits(combo([{ pool_ml: 100 }, { pool_ml: null }]), null)).toBe(0);
    expect(availableUnits(combo([{ pool_ml: 100 }, { pool_ml: undefined }]), null)).toBe(0);
  });

  it("fails closed when its perfumes were not loaded (never sells on unknown liquid)", () => {
    expect(availableUnits(combo(undefined), 500)).toBe(0);
    expect(availableUnits(combo(null), 500)).toBe(0);
    expect(availableUnits(combo([]), 500)).toBe(0);
  });

  it("ignores the combo product's own pool and its own stock column", () => {
    // The combo product's decant_stock_ml is meaningless (always 0 in practice);
    // a stray value there must not make the combo sellable or change its units.
    expect(availableUnits(combo([{ pool_ml: 10 }, { pool_ml: 10 }]), 1000)).toBe(2);
    expect(availableUnits(combo([{ pool_ml: 0 }, { pool_ml: 10 }], { stock: 9 }), 1000)).toBe(0);
  });

  it("scales with the variant size: a 10 ml combo needs 10 ml of each", () => {
    const pools = [{ pool_ml: 35 }, { pool_ml: 50 }];
    expect(availableUnits(combo(pools, { size_ml: 5 }), null)).toBe(7);
    expect(availableUnits(combo(pools, { size_ml: 10 }), null)).toBe(3);
  });

  it("reads per-perfume ml when present (extension point), else the variant size", () => {
    const pools = [{ pool_ml: 30, ml_per_unit: 10 }, { pool_ml: 30 }];
    // 30/10 = 3 for the first perfume, 30/5 = 6 for the second -> 3
    expect(availableUnits(combo(pools), null)).toBe(3);
    // A zero/negative amount is corrupt data, not "free liquid".
    expect(availableUnits(combo([{ pool_ml: 30, ml_per_unit: 0 }, { pool_ml: 30 }]), null)).toBe(0);
  });

  it("accepts numeric strings the API may return for NUMERIC columns", () => {
    const pools = [{ pool_ml: "25.5" as unknown as number }, { pool_ml: 30 }];
    expect(availableUnits(combo(pools), null)).toBe(5);
  });

  it("is never made-to-order, whatever a bad row says", () => {
    const soldOut = resolveAvailability(combo([{ pool_ml: 0 }, { pool_ml: 50 }], { supplier_available: true }), null);
    expect(soldOut.status).toBe("sold_out");
    expect(soldOut.canInquire).toBe(false);

    const inStock = resolveAvailability(combo([{ pool_ml: 50 }, { pool_ml: 50 }]), null);
    expect(inStock).toEqual({
      status: "in_stock",
      units: 10,
      supplierUnits: 0,
      sellableUnits: 10,
      canAddToCart: true,
      canInquire: false,
    });
  });

  it("isDecantLike / isDecantCombo classify the types", () => {
    expect(isDecantLike("decant")).toBe(true);
    expect(isDecantLike("decant_combo")).toBe(true);
    expect(isDecantLike("full_size")).toBe(false);
    expect(isDecantLike("set")).toBe(false);
    expect(isDecantCombo("decant_combo")).toBe(true);
    expect(isDecantCombo("decant")).toBe(false);
  });
});

describe("resolveAvailability: invariants over every combination", () => {
  const types = ["full_size", "set", "decant", "decant_combo"] as const;
  const stocks = [-1, 0, 1, 7];
  const flags = [true, false, null, undefined] as const;
  const pools = [null, undefined, 0, 4, 5, 50];
  // For combos the second argument is ignored; the components carry the liquid.
  const componentSets = [undefined, [], [{ pool_ml: 50 }, { pool_ml: 4 }], [{ pool_ml: 50 }, { pool_ml: 12 }]];

  const cases = types.flatMap((product_type) =>
    stocks.flatMap((stock) =>
      flags.flatMap((supplier_available) =>
        pools.flatMap((pool) =>
          (product_type === "decant_combo" ? componentSets : [undefined]).map((combo_components) => ({
            v: { product_type, size_ml: 5, stock, supplier_available, combo_components } as SupplierAwareVariant,
            pool,
          }))
        )
      )
    )
  );

  it("covers a meaningful number of combinations", () => {
    expect(cases.length).toBe(3 * 4 * 4 * 6 + 4 * 4 * 6 * componentSets.length);
  });

  it("exactly one state; add-to-cart and inquiry are never both offered", () => {
    for (const { v, pool } of cases) {
      const a = resolveAvailability(v, pool);
      expect(["in_stock", "made_to_order", "sold_out"]).toContain(a.status);
      expect(a.canAddToCart && a.canInquire).toBe(false);
      expect(a.canAddToCart).toBe(a.status === "in_stock");
      expect(a.canInquire).toBe(a.status === "made_to_order");
    }
  });

  it("agrees with isInStock/availableUnits: in_stock <=> KROV has units", () => {
    for (const { v, pool } of cases) {
      const a = resolveAvailability(v, pool);
      expect(a.status === "in_stock").toBe(isInStock(v, pool));
      expect(a.units).toBe(a.status === "in_stock" ? availableUnits(v, pool) : 0);
    }
  });

  it("made_to_order only ever for a non-decant with no units and a verified flag", () => {
    for (const { v, pool } of cases) {
      const a = resolveAvailability(v, pool);
      if (a.status !== "made_to_order") continue;
      expect(v.product_type).not.toBe("decant");
      expect(v.product_type).not.toBe("decant_combo");
      expect(v.supplier_available).toBe(true);
      expect(isInStock(v, pool)).toBe(false);
    }
  });

  it("never reaches the purchase flow for anything KROV cannot ship", () => {
    for (const { v, pool } of cases) {
      const a = resolveAvailability(v, pool);
      if (a.canAddToCart) expect(isInStock(v, pool)).toBe(true);
    }
  });

  it("does not mutate its input", () => {
    const v = variant({ stock: 0, supplier_available: true });
    const snapshot = JSON.stringify(v);
    resolveAvailability(v, 10);
    expect(JSON.stringify(v)).toBe(snapshot);
  });
});

describe("supplier-backed units (automated supplier sync)", () => {
  it("is supplier_backed when KROV has no units but the supplier does", () => {
    const result = resolveAvailability(variant({ stock: 0, supplier_units: 2 }), null);
    expect(result).toEqual({
      status: "supplier_backed",
      units: 0,
      supplierUnits: 2,
      sellableUnits: 2,
      canAddToCart: true,
      canInquire: false,
    });
  });

  it("physical stock wins; supplier units only extend the cart cap", () => {
    const result = resolveAvailability(variant({ stock: 1, supplier_units: 2 }), null);
    expect(result.status).toBe("in_stock");
    expect(result.units).toBe(1);
    expect(result.supplierUnits).toBe(2);
    expect(result.sellableUnits).toBe(3);
  });

  it("supplier units beat the manual 'Por encargo' flag", () => {
    expect(resolveAvailability(variant({ stock: 0, supplier_units: 1, supplier_available: true }), null).status).toBe(
      "supplier_backed"
    );
  });

  it.each([0, -1, 1.5, Number.NaN, null, undefined])("fails closed for supplier_units = %s", (units) => {
    const result = resolveAvailability(variant({ stock: 0, supplier_units: units as number }), null);
    expect(result.status).toBe("sold_out");
    expect(result.canAddToCart).toBe(false);
  });

  it("never applies to decants or combos, whatever a bad payload says", () => {
    const dec = variant({ product_type: "decant", size_ml: 5, stock: 0, supplier_units: 5 });
    expect(resolveAvailability(dec, 0).status).toBe("sold_out");
    expect(sellableUnits(dec, 0)).toBe(0);
    const combo = variant({ product_type: "decant_combo", size_ml: 5, stock: 0, supplier_units: 5, combo_components: [] });
    expect(resolveAvailability(combo, null).status).toBe("sold_out");
    expect(supplierUnits(combo)).toBe(0);
  });

  it("keeps availableUnits / isInStock physical-only (SEO, low-stock, offers stay about KROV stock)", () => {
    const v = variant({ stock: 0, supplier_units: 2 });
    expect(availableUnits(v, null)).toBe(0);
    expect(isInStock(v, null)).toBe(false);
    expect(sellableUnits(v, null)).toBe(2);
  });
});
