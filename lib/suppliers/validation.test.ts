import { describe, expect, it } from "vitest";
import { parseEclipseCatalog } from "./eclipse/parser";
import { fixture, portalPage, row } from "./eclipse/__fixtures__/build";
import { findDuplicateProducts, validateSnapshot } from "./validation";
import type { PreviousSnapshot, SyncConfig } from "./types";

const config: SyncConfig = {
  min_catalog_rows: 400,
  max_catalog_drop_pct: 10,
  max_catalog_growth_pct: 50,
  max_mapped_zeroed_pct: 40,
  max_zero_share_increase_pts: 25,
  max_reported_qty: 1000,
  max_invalid_row_pct: 1,
  max_snapshot_age_minutes: 90,
};
const none: PreviousSnapshot = { row_count: null, items: [] };
const parse = (html: string) => parseEclipseCatalog(html, { maxReportedQty: config.max_reported_qty });

/** The previous applied snapshot of a generated N-row catalog (qty i % 7). */
function previousOf(n: number, mapped: (i: number) => boolean = () => false): PreviousSnapshot {
  return {
    row_count: n,
    items: Array.from({ length: n }, (_, i) => ({ external_id: String(1000 + i), qty: i % 7, mapped: mapped(i) })),
  };
}

describe("validateSnapshot — apply", () => {
  it("applies a clean 517-row catalog on first sync", () => {
    expect(validateSnapshot(parse(portalPage(517)), config, none).verdict).toBe("apply");
  });

  it("applies when the size moves within bounds, with a warning above 3%", () => {
    const v = validateSnapshot(parse(portalPage(500)), config, previousOf(517));
    expect(v.verdict).toBe("apply");
    expect(v.warnings.some((w) => w.startsWith("catalog_size_changed"))).toBe(true);
  });

  it("is not hard-coded to 517", () => {
    expect(validateSnapshot(parse(portalPage(430)), config, previousOf(440)).verdict).toBe("apply");
  });
});

describe("validateSnapshot — reject (the page is not a catalog)", () => {
  it.each([
    ["challenge page", fixture("challenge.html"), "blocked"],
    ["login page", fixture("login.html"), "session_expired"],
    ["truncated body", portalPage(517, { truncate: true }), "truncated_response"],
    ["redesigned markup", fixture("changed-structure.html"), "structure_changed"],
  ])("%s", (_label, html, code) => {
    const v = validateSnapshot(parse(html), config, previousOf(517));
    expect(v.verdict).toBe("reject");
    if (v.verdict === "reject") expect(v.rejectCode).toBe(code);
  });

  it("rejects when some row markers could not be read", () => {
    const html = portalPage([...Array.from({ length: 450 }, (_, i) => row({}, i)), `<tr class="ec-may-row" data-id="9" data-t="a>b"`]);
    const v = validateSnapshot(parse(html), config, none);
    expect(v.verdict).toBe("reject");
    if (v.verdict === "reject") expect(v.rejectCode).toBe("unparsed_rows");
  });
});

describe("validateSnapshot — quarantine (suspicious catalog, keep the last good one)", () => {
  const reasons = (html: string, previous = previousOf(517), cfg = config) => {
    const v = validateSnapshot(parse(html), cfg, previous);
    return v.verdict === "quarantine" ? v.reasons : [];
  };

  it("an empty catalog page is never applied (rejected as a structure change)", () => {
    const v = validateSnapshot(parse(portalPage([])), config, previousOf(517));
    expect(v.verdict).toBe("reject");
    if (v.verdict === "reject") expect(v.rejectCode).toBe("structure_changed");
  });

  it("duplicate ids", () => {
    const rows = Array.from({ length: 517 }, (_, i) => row({ id: i === 1 ? "1000" : undefined }, i));
    expect(reasons(portalPage(rows))).toContain("duplicate_ids");
  });

  it("too many invalid rows (> 1%)", () => {
    const rows = Array.from({ length: 517 }, (_, i) => row(i < 10 ? { max: "-1" } : {}, i));
    expect(reasons(portalPage(rows))).toContain("invalid_rows");
  });

  it("a few invalid rows (<= 1%) only warn", () => {
    const rows = Array.from({ length: 517 }, (_, i) => row(i < 3 ? { max: "x" } : {}, i));
    const v = validateSnapshot(parse(portalPage(rows)), config, previousOf(517));
    expect(v.verdict).toBe("apply");
    expect(v.warnings).toContain("invalid_rows:3");
  });

  it("below the minimum catalog size", () => {
    expect(reasons(portalPage(200), none)).toContain("catalog_too_small");
  });

  it("shrank more than 10% since the last applied catalog", () => {
    expect(reasons(portalPage(450), previousOf(517))).toContain("catalog_shrank");
  });

  it("grew more than 50%", () => {
    expect(reasons(portalPage(800), previousOf(517))).toContain("catalog_grew");
  });

  it("a jump in the share of sold-out rows", () => {
    const rows = Array.from({ length: 517 }, (_, i) => row({ max: i < 300 ? "0" : "4" }, i));
    expect(reasons(portalPage(rows))).toContain("zero_share_jump");
  });

  it("most mapped products going to 0 at once", () => {
    // 10 mapped products with stock (ids 1001..1010 have qty 1..6 > 0 except multiples of 7).
    const previous = previousOf(517, (i) => i >= 1 && i <= 10);
    const rows = Array.from({ length: 517 }, (_, i) => row(i >= 1 && i <= 10 ? { max: "0" } : {}, i));
    expect(reasons(portalPage(rows), previous)).toContain("mapped_mass_zero");
  });

  it("mass-zero needs a sample of 5 mapped products", () => {
    const previous = previousOf(517, (i) => i >= 1 && i <= 3);
    const rows = Array.from({ length: 517 }, (_, i) => row(i >= 1 && i <= 3 ? { max: "0" } : {}, i));
    expect(reasons(portalPage(rows), previous)).not.toContain("mapped_mass_zero");
  });

  it("thresholds come from config", () => {
    const strict = { ...config, max_catalog_drop_pct: 1 };
    expect(reasons(portalPage(505), previousOf(517), strict)).toContain("catalog_shrank");
    expect(reasons(portalPage(505), previousOf(517))).not.toContain("catalog_shrank");
  });
});

describe("findDuplicateProducts", () => {
  it("groups different ids that describe the same bottle", () => {
    const parsed = parse(
      portalPage([
        row({ id: "1", name: "Erba Pura", brand: "Xerjoff", ml: "100ml" }),
        row({ id: "2", name: "ERBA  PURA", brand: "Xerjoff", ml: "100 ml" }),
        row({ id: "3", name: "Erba Pura", brand: "Xerjoff", ml: "50ml" }),
      ])
    );
    expect(findDuplicateProducts(parsed.items)).toEqual([["1", "2"]]);
  });
});
