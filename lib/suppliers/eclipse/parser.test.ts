import { describe, expect, it } from "vitest";
import { decodeEntities, parseEclipseCatalog, parseSizeMl } from "./parser";
import { fixture, portalPage, row } from "./__fixtures__/build";

const opts = { maxReportedQty: 1000 };

describe("parseEclipseCatalog — saved portal fixture", () => {
  const parsed = parseEclipseCatalog(fixture("portal.html"), opts);

  it("reads every ec-may-row and nothing else", () => {
    // 6 rows carry the class; the ec-may-other row is ignored.
    expect(parsed.rowsFound).toBe(6);
    expect(parsed.signals.rowMarkerCount).toBe(6);
    expect(parsed.signals.complete).toBe(true);
    expect(parsed.signals.loginForm).toBe(false);
    expect(parsed.signals.challenge).toBe(false);
  });

  it("extracts the confirmed fields, ids verbatim", () => {
    const rebel = parsed.items.find((i) => i.external_id === "31");
    expect(rebel).toEqual({
      external_id: "31",
      name: "9PM Rebel",
      brand: "Afnan",
      presentation: "100ml",
      size_ml: 100,
      image_url: "https://example.test/uploads/9-pm-rebel.webp",
      gender: "h",
      release_year: 2024,
      category_group: "0",
      cost_price: 18500,
      reported_qty: 11,
    });
  });

  it("decodes entities, handles single quotes, extra classes and a 0 quantity", () => {
    const lb = parsed.items.find((i) => i.external_id === "102");
    expect(lb?.brand).toBe("Dolce & Gabbana");
    expect(lb?.name).toBe('Light Blue "Intense"');
    expect(lb?.size_ml).toBe(125);
    expect(lb?.reported_qty).toBe(0);
    const set = parsed.items.find((i) => i.external_id === "77");
    expect(set?.name).toBe("Khamrah – Qahwa".replace("–", String.fromCharCode(0x2013)));
    expect(set?.size_ml).toBeNull();
    expect(set?.cost_price).toBeNull();
  });

  it("keeps an unparseable price as unknown cost, never as a reason to drop availability", () => {
    const hawas = parsed.items.find((i) => i.external_id === "90");
    expect(hawas?.reported_qty).toBe(6);
    expect(hawas?.cost_price).toBeNull();
    expect(parsed.issues).toContainEqual({ row: 6, external_id: "90", code: "invalid_price" });
  });

  it("leaves rows it cannot read safely OUT of the items (never as quantity 0)", () => {
    expect(parsed.items.map((i) => i.external_id).sort()).toEqual(["102", "31", "77", "90"]);
    expect(parsed.issues).toContainEqual({ row: 4, external_id: "88", code: "invalid_quantity" });
    expect(parsed.issues).toContainEqual({ row: 5, external_id: null, code: "missing_id" });
  });

  it("reports structure without names, ids or prices", () => {
    expect(parsed.structure.attributeCoverage["data-max"]).toBe(6);
    expect(parsed.structure.quantity).toMatchObject({ zero: 1, min: 0, max: 11 });
    const text = JSON.stringify(parsed.structure);
    expect(text).not.toContain("Rebel");
    expect(text).not.toContain("18500");
  });
});

describe("parseEclipseCatalog — edge cases", () => {
  it("detects duplicate ids", () => {
    const parsed = parseEclipseCatalog(portalPage([row({ id: "5" }, 0), row({ id: "5" }, 1), row({ id: "6" }, 2)]), opts);
    expect(parsed.duplicateIds).toEqual(["5"]);
    expect(parsed.items).toHaveLength(3);
  });

  it.each([
    ["missing quantity", { max: null }, "missing_quantity"],
    ["empty quantity", { max: "" }, "missing_quantity"],
    ["negative quantity", { max: "-1" }, "invalid_quantity"],
    ["decimal quantity", { max: "2.5" }, "invalid_quantity"],
    ["text quantity", { max: "N/A" }, "invalid_quantity"],
    ["absurd quantity", { max: "5000" }, "quantity_too_large"],
    ["missing name", { name: "" }, "missing_name"],
    ["malformed id", { id: "31; DROP" }, "invalid_id"],
  ])("rejects a row with %s", (_label, spec, code) => {
    const parsed = parseEclipseCatalog(portalPage([row(spec as never, 0)]), opts);
    expect(parsed.items).toHaveLength(0);
    expect(parsed.issues[0]?.code).toBe(code);
  });

  it("an empty but complete page has 0 rows and 0 markers", () => {
    const parsed = parseEclipseCatalog(portalPage([]), opts);
    expect(parsed.rowsFound).toBe(0);
    expect(parsed.signals.rowMarkerCount).toBe(0);
    expect(parsed.signals.complete).toBe(true);
  });

  it("flags a truncated response", () => {
    const parsed = parseEclipseCatalog(portalPage(517, { truncate: true }), opts);
    expect(parsed.signals.complete).toBe(false);
    expect(parsed.rowsFound).toBeLessThan(517);
  });

  it("parses a full-size catalog of 517 rows", () => {
    const parsed = parseEclipseCatalog(portalPage(517), opts);
    expect(parsed.rowsFound).toBe(517);
    expect(parsed.items).toHaveLength(517);
    expect(parsed.duplicateIds).toEqual([]);
  });

  it("recognizes the login page and a challenge page", () => {
    expect(parseEclipseCatalog(fixture("login.html"), opts).signals.loginForm).toBe(true);
    const ch = parseEclipseCatalog(fixture("challenge.html"), opts);
    expect(ch.signals.challenge).toBe(true);
    expect(ch.rowsFound).toBe(0);
  });

  it("a redesigned page yields no rows and no markers (the validator rejects it)", () => {
    const parsed = parseEclipseCatalog(fixture("changed-structure.html"), opts);
    expect(parsed.rowsFound).toBe(0);
    expect(parsed.signals.rowMarkerCount).toBe(0);
    expect(parsed.items).toEqual([]);
  });

  it("counts a row marker the tag reader could not parse", () => {
    const html = portalPage([row({}, 0), `<tr class="ec-may-row" data-id="9" data-t="a>b" data-max=3`]);
    const parsed = parseEclipseCatalog(html, opts);
    expect(parsed.signals.rowMarkerCount).toBeGreaterThan(parsed.rowsFound);
  });

  it("drops non-http image urls", () => {
    const parsed = parseEclipseCatalog(portalPage([row({ extra: ' data-img="javascript:alert(1)"' }, 0)]), opts);
    expect(parsed.items[0].image_url).toBeNull();
  });
});

describe("helpers", () => {
  it("parseSizeMl reads plain ml only", () => {
    expect(parseSizeMl("100ml")).toBe(100);
    expect(parseSizeMl("100 ML")).toBe(100);
    expect(parseSizeMl("3,5 ml")).toBe(3.5);
    expect(parseSizeMl("Set")).toBeNull();
    expect(parseSizeMl("3.4oz")).toBeNull();
    expect(parseSizeMl("2 x 100ml")).toBeNull();
    expect(parseSizeMl(null)).toBeNull();
  });

  it("decodeEntities handles named, decimal and hex entities and leaves junk alone", () => {
    expect(decodeEntities("a &amp; b &quot;c&quot; &#39;d&#39; &#x41;")).toBe(`a & b "c" 'd' A`);
    expect(decodeEntities("&bogus; &#99999999;")).toBe("&bogus; &#99999999;");
  });
});
