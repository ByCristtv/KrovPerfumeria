import { describe, expect, it } from "vitest";
import { formatColones, formatCount, formatDecimal, formatLongDate, formatShortDateTime } from "./format";

const TZ = "America/Costa_Rica";
/** Every byte must be plain ASCII space / printable: no NBSP or narrow NBSP from ICU. */
const exotic = (s: string) => [...s].some((ch) => ch.charCodeAt(0) === 0xa0 || ch.charCodeAt(0) === 0x202f);

describe("deterministic giveaway formatting (hydration-safe)", () => {
  it("groups digits with a plain space", () => {
    expect(formatCount(5210)).toBe("5 210");
    expect(formatCount(1234567)).toBe("1 234 567");
    expect(formatCount(-1500)).toBe("-1 500");
    expect(formatColones(50000)).toBe("₡50 000");
    expect(formatDecimal(86.6666)).toBe("86,67");
  });

  it("dates are spelled in Spanish, in Costa Rica time, 24 h", () => {
    expect(formatLongDate("2026-12-25T05:59:00Z", TZ)).toBe("24 de diciembre de 2026");
    expect(formatLongDate("2026-12-25T05:59:00Z", TZ, true)).toBe("24 de diciembre de 2026, 23:59");
    expect(formatShortDateTime("2026-11-18T10:00:00Z", TZ)).toBe("18 nov 2026, 04:00");
  });

  it("never emits the ICU-dependent invisible spaces", () => {
    for (const s of [formatCount(1234567), formatColones(25000), formatLongDate("2026-01-01T00:00:00Z", TZ, true)]) {
      expect(exotic(s)).toBe(false);
    }
  });

  it("invalid input degrades quietly", () => {
    expect(formatLongDate("nope", TZ)).toBe("");
    expect(formatShortDateTime("nope", TZ)).toBe("—");
    expect(formatCount(Number.NaN)).toBe("—");
  });
});
