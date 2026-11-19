import { describe, expect, it } from "vitest";
import { emptyGiveawayForm, giveawayFormSchema, slugify, toSavePayload, type GiveawayFormValues } from "./schema";

const IMG = "https://abc.supabase.co/storage/v1/object/public/giveaway-images/giveaways/x.webp";

function valid(overrides: Partial<GiveawayFormValues> = {}): GiveawayFormValues {
  return {
    ...emptyGiveawayForm(),
    title: "Sorteo de Navidad",
    slug: "sorteo-de-navidad",
    prizeTitle: "Un perfume a elección",
    prizeValueCrc: 50000,
    startsAt: "2026-12-01T00:00",
    endsAt: "2026-12-24T23:59",
    coverImageUrl: IMG,
    ...overrides,
  };
}

const issues = (values: GiveawayFormValues) => {
  const result = giveawayFormSchema.safeParse(values);
  return result.success ? [] : result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
};

describe("giveawayFormSchema", () => {
  it("accepts a complete KROV-only giveaway", () => {
    expect(issues(valid())).toEqual([]);
  });

  it("dates: the end must follow the start", () => {
    expect(issues(valid({ endsAt: "2026-11-30T00:00" }))).toEqual([expect.stringMatching(/^endsAt: /)]);
  });

  it("at least one source", () => {
    const v = valid();
    v.sources.krov.enabled = false;
    expect(issues(v).some((i) => i.startsWith("sources:"))).toBe(true);
  });

  it("registered / ranks audiences refuse social sources (identities are never linked)", () => {
    const v = valid({ audience: "registered" });
    v.sources.instagram.enabled = true;
    expect(issues(v)).toEqual([expect.stringMatching(/^audience: .*KROV/)]);
  });

  it("ranks audience needs at least one rank", () => {
    expect(issues(valid({ audience: "ranks", eligibleLevels: [] }))).toEqual([expect.stringMatching(/^eligibleLevels: /)]);
    expect(issues(valid({ audience: "ranks", eligibleLevels: [3, 4] }))).toEqual([]);
  });

  it("purchase bonuses need the KROV source and at least one increasing tier", () => {
    const v = valid();
    v.sources.krov.enabled = false;
    v.sources.instagram.enabled = true;
    v.purchase = { ...v.purchase, enabled: true, tiers: [{ minValue: 1, entries: 4 }] };
    expect(issues(v)).toContainEqual(expect.stringMatching(/^purchase\.enabled: .*KROV/));

    const w = valid();
    w.purchase = { ...w.purchase, enabled: true, tiers: [] };
    expect(issues(w)).toContainEqual(expect.stringMatching(/^purchase\.tiers: /));

    const x = valid();
    x.purchase = { ...x.purchase, enabled: true, tiers: [{ minValue: 4, entries: 8 }, { minValue: 2, entries: 4 }] };
    expect(issues(x)).toContainEqual(expect.stringMatching(/^purchase\.tiers: .*mayor/));
  });

  it("only received / shipped orders can count", () => {
    const v = valid();
    (v.purchase.eligibleStatuses as string[]) = ["pending"];
    expect(issues(v).some((i) => i.startsWith("purchase.eligibleStatuses"))).toBe(true);
  });

  it("a custom period needs ordered dates", () => {
    const v = valid();
    v.purchase = { ...v.purchase, period: "custom", periodFrom: "2026-12-10T00:00", periodTo: "2026-12-01T00:00" };
    expect(issues(v)).toContainEqual(expect.stringMatching(/^purchase\.periodTo: /));
  });

  it("a step cannot validate against a disabled source", () => {
    const v = valid({
      steps: [{ title: "Síguenos en TikTok", description: "", imageUrl: null, isRequired: true, validationMethod: "tiktok_follower" }],
    });
    expect(issues(v)).toEqual([expect.stringMatching(/^steps\.0\.validationMethod: /)]);
  });

  it("images must come from the giveaway bucket", () => {
    expect(issues(valid({ coverImageUrl: "https://evil.example/x.png" }))).toEqual([expect.stringMatching(/^coverImageUrl: /)]);
    expect(issues(valid({ coverImageUrl: "javascript:alert(1)" }))).toEqual([expect.stringMatching(/^coverImageUrl: /)]);
  });

  it("the prize value is optional and never hardcoded", () => {
    expect(issues(valid({ prizeValueCrc: null }))).toEqual([]);
    expect(giveawayFormSchema.parse(valid({ prizeValueCrc: Number.NaN })).prizeValueCrc).toBeNull();
  });
});

describe("toSavePayload", () => {
  it("converts Costa Rica wall-clock time to UTC instants (UTC-6)", () => {
    const payload = toSavePayload(giveawayFormSchema.parse(valid()));
    expect(payload.starts_at).toBe("2026-12-01T06:00:00.000Z");
    expect(payload.ends_at).toBe("2026-12-25T05:59:00.000Z");
  });

  it("sorts tiers, dedupes statuses and drops levels outside the ranks audience", () => {
    const v = valid({ eligibleLevels: [4] });
    v.purchase = {
      ...v.purchase,
      enabled: true,
      eligibleStatuses: ["received", "shipped"],
      tiers: [
        { minValue: 1, entries: 4 },
        { minValue: 2, entries: 8 },
      ],
    };
    const payload = toSavePayload(giveawayFormSchema.parse(v));
    expect(payload.eligible_levels).toEqual([]);
    expect(payload.purchase.tiers).toEqual([
      { min_value: 1, entries: 4 },
      { min_value: 2, entries: 8 },
    ]);
    expect(payload.purchase.period_from).toBeNull();
  });

  it("maps every source with its base entries", () => {
    const payload = toSavePayload(giveawayFormSchema.parse(valid()));
    expect(payload.sources).toEqual({
      krov: { enabled: true, base_entries: 1 },
      instagram: { enabled: false, base_entries: 1 },
      tiktok: { enabled: false, base_entries: 1 },
    });
  });
});

describe("slugify", () => {
  it("builds a URL slug from a Spanish title", () => {
    expect(slugify("Sorteo de Navidad: ¡Perfume Árabe! 2026")).toBe("sorteo-de-navidad-perfume-arabe-2026");
    expect(slugify("  --  ")).toBe("");
  });
});
