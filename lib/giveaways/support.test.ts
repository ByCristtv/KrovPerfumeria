import { describe, expect, it } from "vitest";
import { csvCell, csvDocument } from "./csv";
import { fromZonedInputValue, toZonedInputValue } from "./datetime";
import { giveawayErrorMessage, parseGiveawayError, describeGiveawayRpcError } from "./errors";
import { bonusEntriesFor, describeTierRange, tierProblems, tierRanges } from "./purchaseTiers";
import { parseRichText } from "./richText";

describe("purchase tiers (mirror of the SQL lookup)", () => {
  const tiers = [
    { minValue: 1, entries: 4 },
    { minValue: 2, entries: 8 },
    { minValue: 4, entries: 12 },
    { minValue: 7, entries: 20 },
  ];

  it("ranges: 1 / 2–3 / 4–6 / 7+", () => {
    expect(tierRanges(tiers)).toEqual([
      { from: 1, to: 1, entries: 4 },
      { from: 2, to: 3, entries: 8 },
      { from: 4, to: 6, entries: 12 },
      { from: 7, to: null, entries: 20 },
    ]);
    expect(tierRanges(tiers).map((r) => describeTierRange("order_count", r))).toEqual([
      "1 compra",
      "2–3 compras",
      "4–6 compras",
      "7+ compras",
    ]);
  });

  it("one tier per identity, never summed; cap applied; zero below the first tier", () => {
    expect([0, 1, 2, 3, 4, 6, 7, 99].map((v) => bonusEntriesFor(v, tiers, null))).toEqual([0, 4, 8, 8, 12, 12, 20, 20]);
    expect(bonusEntriesFor(99, tiers, 10)).toBe(10);
  });

  it("validates increasing minimums and entry bounds", () => {
    expect(tierProblems(tiers)).toEqual([]);
    expect(tierProblems([{ minValue: 3, entries: 1 }, { minValue: 3, entries: 2 }])).toHaveLength(1);
    expect(tierProblems([{ minValue: 0, entries: 0 }])).toHaveLength(2);
  });
});

describe("errors", () => {
  it("parses known codes with details and ignores unknown text", () => {
    expect(parseGiveawayError("giveaway_step_source_disabled:2")).toEqual({ code: "giveaway_step_source_disabled", detail: "2" });
    expect(parseGiveawayError("giveaway_locked")).toEqual({ code: "giveaway_locked" });
    expect(parseGiveawayError('duplicate key value violates unique constraint "x"')).toBeNull();
    expect(giveawayErrorMessage({ code: "giveaway_step_source_disabled", detail: "2" })).toMatch(/paso 2/i);
  });

  it("never leaks SQL text; missing migrations are named", () => {
    const missing = (e: { code?: string }) => e.code === "PGRST202";
    expect(describeGiveawayRpcError({ message: "relation secret_table blah" }, missing)).not.toMatch(/secret_table/);
    expect(describeGiveawayRpcError({ code: "PGRST202", message: "x" }, missing)).toMatch(/migraciones/);
  });
});

describe("csv", () => {
  it("quotes every cell and neutralises spreadsheet formulas", () => {
    expect(csvCell('a "b"')).toBe('"a ""b"""');
    expect(csvCell("=HYPERLINK(1)")).toBe(`"'=HYPERLINK(1)"`);
    expect(csvCell("@cmd")).toBe(`"'@cmd"`);
    expect(csvCell("-1+2")).toBe(`"'-1+2"`);
    expect(csvCell(-5)).toBe('"-5"'); // numbers are data, not formulas
    expect(csvCell(null)).toBe('""');
  });

  it("starts with a BOM and uses CRLF", () => {
    const doc = csvDocument(["a"], [["x"]]);
    expect(doc.charCodeAt(0)).toBe(0xfeff);
    expect(doc.slice(1)).toBe('"a"\r\n"x"\r\n');
  });
});

describe("rich text", () => {
  it("paragraphs, line breaks, bullet and numbered lists — text only", () => {
    expect(parseRichText("Hola\nmundo\n\n- uno\n- dos\n\n1. a\n2) b\n\n<script>x</script>")).toEqual([
      { type: "paragraph", lines: ["Hola", "mundo"] },
      { type: "list", ordered: false, items: ["uno", "dos"] },
      { type: "list", ordered: true, items: ["a", "b"] },
      { type: "paragraph", lines: ["<script>x</script>"] },
    ]);
    expect(parseRichText("")).toEqual([]);
  });
});

describe("Costa Rica date inputs", () => {
  it("round-trips through UTC", () => {
    const iso = fromZonedInputValue("2026-12-24T23:59");
    expect(iso).toBe("2026-12-25T05:59:00.000Z");
    expect(toZonedInputValue(iso)).toBe("2026-12-24T23:59");
  });

  it("rejects malformed and impossible values", () => {
    expect(fromZonedInputValue("2026-02-30T10:00")).toBeNull();
    expect(fromZonedInputValue("24/12/2026")).toBeNull();
    expect(toZonedInputValue("nope")).toBe("");
  });
});
