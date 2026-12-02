import { describe, expect, it } from "vitest";
import { brandsMatch, normalizeText, suggestMatches, type MatchableVariant } from "./matching";

const v = (id: string, name: string, brand: string, size: number, type = "full_size"): MatchableVariant => ({
  variant_id: id,
  product_name: name,
  brand_name: brand,
  size_ml: size,
  product_type: type,
});

const VARIANTS = [
  v("rebel-100", "9PM Rebel", "Afnan", 100),
  v("9pm-100", "9PM", "Afnan", 100),
  v("rebel-50", "9PM Rebel", "Afnan", 50),
  v("khamrah", "Khamrah", "Lattafa", 100),
  v("rebel-decant", "9PM Rebel", "Afnan", 100, "decant"),
  v("cdn-edp", "Club de Nuit Intense Man EDP", "Armaf", 105),
];

describe("suggestMatches", () => {
  it("suggests the same-brand, same-size bottle, best first", () => {
    const s = suggestMatches({ name: "9PM Rebel", brand: "Afnan", size_ml: 100 }, VARIANTS);
    expect(s[0].variant_id).toBe("rebel-100");
    expect(s.map((x) => x.variant_id)).not.toContain("rebel-50");
  });

  it("never suggests a decant or another brand", () => {
    const s = suggestMatches({ name: "9PM Rebel", brand: "Afnan", size_ml: 100 }, VARIANTS);
    expect(s.map((x) => x.variant_id)).not.toContain("rebel-decant");
    expect(suggestMatches({ name: "9PM Rebel", brand: "Lattafa", size_ml: 100 }, VARIANTS)).toEqual([]);
    expect(suggestMatches({ name: "9PM Rebel", brand: null, size_ml: 100 }, VARIANTS)).toEqual([]);
  });

  it("folds concentration phrases and accents", () => {
    const s = suggestMatches(
      { name: "Club de Nuit Intense Man Eau de Parfum", brand: "ARMAF", size_ml: 105 },
      VARIANTS
    );
    expect(s[0]?.variant_id).toBe("cdn-edp");
    expect(normalizeText("Éclat d'Arpège")).toBe("eclat d arpege");
  });

  it("flags near-ties as ambiguous", () => {
    const s = suggestMatches({ name: "9PM", brand: "Afnan", size_ml: 100 }, VARIANTS);
    expect(s.length).toBeGreaterThan(0);
    // "9PM" vs "9PM" = 100, vs "9PM Rebel" = 50: not within 10 points.
    expect(s[0]).toMatchObject({ variant_id: "9pm-100", ambiguous: false });
  });

  it("requires a minimum name similarity", () => {
    expect(suggestMatches({ name: "Totally Different", brand: "Afnan", size_ml: 100 }, VARIANTS)).toEqual([]);
  });

  it("with an unknown supplier size, considers every size of the brand", () => {
    const s = suggestMatches({ name: "9PM Rebel", brand: "Afnan", size_ml: null }, VARIANTS);
    expect(s.map((x) => x.variant_id).sort()).toEqual(["9pm-100", "rebel-100", "rebel-50"].sort());
    expect(s.find((x) => x.variant_id === "rebel-100")?.ambiguous).toBe(true);
  });
});

describe("brandsMatch", () => {
  it("ignores case, accents, spacing and &", () => {
    expect(brandsMatch("Dolce & Gabbana", "dolce and gabbana")).toBe(true);
    expect(brandsMatch("Maison Francis Kurkdjian", "MaisonFrancis Kurkdjian")).toBe(true);
    expect(brandsMatch("Armaf", "Afnan")).toBe(false);
  });
});
