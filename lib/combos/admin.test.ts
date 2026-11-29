import { describe, expect, it } from "vitest";
import type { ComboItem } from "@/types/product";
import { comboCapacity, comboSaveErrorMessage, validateComboSelection } from "./admin";

const item = (productId: string, poolMl: number): ComboItem => ({
  productId,
  name: productId,
  brand: null,
  slug: productId,
  isListed: true,
  poolMl,
});

describe("comboCapacity", () => {
  it("is the perfume that runs out first, and names it", () => {
    const c = comboCapacity([item("eros", 100), item("aqua", 23), item("swy", 60)], 5);
    expect(c.units).toBe(4);
    expect(c.limiting?.productId).toBe("aqua");
  });

  it("is 0 with no perfumes, no valid size, or an empty pool", () => {
    expect(comboCapacity([], 5)).toEqual({ units: 0, limiting: null });
    expect(comboCapacity([item("a", 50)], 0)).toEqual({ units: 0, limiting: null });
    expect(comboCapacity([item("a", 50), item("b", 0)], 5).units).toBe(0);
    expect(comboCapacity([item("a", 50), item("b", Number.NaN)], 5).units).toBe(0);
  });
});

describe("validateComboSelection", () => {
  it("accepts 2..12 distinct perfumes that are not the combo itself", () => {
    expect(validateComboSelection(["a", "b"], "combo")).toBeNull();
    expect(validateComboSelection(Array.from({ length: 12 }, (_, i) => `p${i}`), "combo")).toBeNull();
  });

  it("rejects what the database would reject, in Spanish", () => {
    expect(validateComboSelection(["a"], "combo")).toMatch(/entre 2 y 12/);
    expect(validateComboSelection(Array.from({ length: 13 }, (_, i) => `p${i}`), "combo")).toMatch(/entre 2 y 12/);
    expect(validateComboSelection(["a", "a"], "combo")).toMatch(/repetirse/);
    expect(validateComboSelection(["a", "combo"], "combo")).toMatch(/sí mismo/);
  });
});

describe("comboSaveErrorMessage", () => {
  it.each([
    ["Insufficient privilege: admin only.", /administrador/],
    ["A combo needs between 2 and 12 perfumes (got 1).", /entre 2 y 12/],
    ["A perfume cannot appear twice in the same combo.", /repetirse/],
    ["A combo cannot contain itself.", /sí mismo/],
    ['Product x has no variants yet; create its "Combo de decants" variant first.', /todavía no tiene variantes/],
    ['Product x has 1 variant(s) that are not "Combo de decants"; a combo product sells only combo variants.', /solo puede vender/],
    ["Product x is a perfume inside another combo; combos cannot be nested.", /otro combo/],
    ["These products are combos themselves and cannot be inside a combo: X", /otro combo/],
    ["Unknown perfume id(s): 123", /ya no existe/],
    ["Could not find the function public.admin_set_combo_items", /migración/],
  ])("maps %s", (raw, expected) => {
    expect(comboSaveErrorMessage(raw)).toMatch(expected);
  });

  it("never shows raw text for anything else", () => {
    expect(comboSaveErrorMessage("deadlock detected")).toBe(
      "No se pudieron guardar los perfumes del combo. Intenta de nuevo."
    );
    expect(comboSaveErrorMessage(null)).toMatch(/Intenta de nuevo/);
  });
});
