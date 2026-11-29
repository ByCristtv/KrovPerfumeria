import { describe, expect, it } from "vitest";
import { comboPourLabel, comboPoursFor, type ComboDeductionRow } from "./orders";

const row = (variant: string, name: string, brand: string | null, ml: number | string = 5, qty = 1): ComboDeductionRow => ({
  combo_variant_id: variant,
  source_name: name,
  source_brand: brand,
  ml_per_unit: ml,
  quantity: qty,
});

describe("comboPoursFor", () => {
  it("lists the perfumes of THIS combo line only, alphabetically by brand then name", () => {
    const pours = comboPoursFor(
      [
        row("c5", "Stronger With You Intensely", "Emporio Armani"),
        row("c5", "Eros Flame", "Versace"),
        row("c5", "Odyssey Aqua", "Armaf"),
        row("c10", "Other", "Zeta", 10),
      ],
      "c5"
    );
    expect(pours.map(comboPourLabel)).toEqual([
      "Armaf — Odyssey Aqua",
      "Emporio Armani — Stronger With You Intensely",
      "Versace — Eros Flame",
    ]);
    expect(pours.every((p) => p.mlPerUnit === 5)).toBe(true);
  });

  it("collapses the same perfume recorded twice (the variant on two lines)", () => {
    const pours = comboPoursFor([row("c5", "Eros Flame", "Versace", "5", 1), row("c5", "Eros Flame", "Versace", "5", 2)], "c5");
    expect(pours).toEqual([{ name: "Eros Flame", brand: "Versace", mlPerUnit: 5 }]);
  });

  it("is empty without a snapshot or a variant id", () => {
    expect(comboPoursFor(null, "c5")).toEqual([]);
    expect(comboPoursFor([row("c5", "A", null)], null)).toEqual([]);
    expect(comboPoursFor([row("c5", "A", null)], "other")).toEqual([]);
  });

  it("labels without a brand use the name alone", () => {
    expect(comboPourLabel({ name: "Solo", brand: null, mlPerUnit: 5 })).toBe("Solo");
  });
});
