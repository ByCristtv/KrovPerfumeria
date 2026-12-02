import type {
  CatalogStructure,
  PageSignals,
  ParseIssue,
  ParsedCatalog,
  SupplierCatalogItem,
} from "../types";

/**
 * Eclipse wholesale portal parser.
 *
 * The portal renders its whole catalog server-side as table rows:
 *
 *   <tr class="ec-may-row" data-id="31" data-t="9PM Rebel" data-marca="Afnan"
 *       data-ml="100ml" data-img="https://…" data-gen="h" data-anio="2024"
 *       data-grupo="0" data-p="18500" data-max="11" …>
 *
 * Pure and dependency-free on purpose: it runs on a saved HTML string, so every
 * behavior is testable with local fixtures and no portal access.
 *
 * What it guarantees:
 *   - A row that cannot be read safely is reported as an issue and left OUT of
 *     `items`. It is never turned into "quantity 0": a parser failure must not
 *     look like the supplier being out of stock.
 *   - Supplier ids are preserved verbatim (trimmed), never renumbered.
 *   - Only the fields KROV needs are extracted. Search keywords (data-buscar)
 *     and the listing date (data-ing) are ignored.
 *
 * `data-max` is read as "the supplier-reported quantity". Whether it is real
 * stock or a per-account purchase limit is NOT verified (see the runbook), so
 * the rest of the system only ever uses it as a conservative upper bound.
 */

export const ECLIPSE_PARSER_VERSION = "eclipse-html-1";

/** The class token that marks a catalog row. */
export const ECLIPSE_ROW_CLASS = "ec-may-row";

// An opening <tr …> tag. Attribute values may contain ">" only inside quotes.
const TR_TAG =
  /<tr\b((?:\s+[^\s=>"'/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*\/?>/gi;
const ATTRIBUTE =
  /([^\s=>"'/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
// Raw occurrences of the row class, to notice rows the tag regex could not read.
const ROW_MARKER = /class\s*=\s*(?:"[^"]*\bec-may-row\b[^"]*"|'[^']*\bec-may-row\b[^']*'|ec-may-row\b)/gi;

const LOGIN_FORM = /name\s*=\s*["']?ec_may_pass\b/i;
const CHALLENGE =
  /window\._cf_chl_opt|cf-chl-widget|id=["']challenge-(?:form|running|stage)|<title>\s*(?:just a moment|attention required)/i;

const EXTERNAL_ID = /^[A-Za-z0-9_-]{1,64}$/;
const QUANTITY = /^\d{1,7}$/;
const PRICE = /^\d{1,10}(?:\.\d{1,2})?$/;
const SIZE_ML = /^\s*(\d{1,5}(?:[.,]\d{1,2})?)\s*ml\s*$/i;
const YEAR = /^\d{4}$/;

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

/** Decode the HTML entities an attribute value can carry. */
export function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, body: string) => {
    if (body[0] === "#") {
      const code =
        body[1] === "x" || body[1] === "X"
          ? Number.parseInt(body.slice(2), 16)
          : Number.parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return match;
      try {
        return String.fromCodePoint(code);
      } catch {
        return match;
      }
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}

/** Attributes of one tag's attribute string, lower-cased names, decoded values. */
export function parseAttributes(source: string): Map<string, string> {
  const attrs = new Map<string, string>();
  ATTRIBUTE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ATTRIBUTE.exec(source)) !== null) {
    const name = m[1].toLowerCase();
    const raw = m[2] ?? m[3] ?? m[4] ?? "";
    // First occurrence wins, as in a browser.
    if (!attrs.has(name)) attrs.set(name, decodeEntities(raw));
  }
  return attrs;
}

function clean(value: string | undefined, max: number): string | null {
  if (value === undefined) return null;
  const trimmed = value.replace(/\s+/g, " ").trim();
  if (!trimmed) return null;
  return trimmed.slice(0, max);
}

/** "100ml", "100 ML", "3,5 ml" -> number; anything else (e.g. "Set") -> null. */
export function parseSizeMl(presentation: string | null): number | null {
  if (!presentation) return null;
  const m = SIZE_ML.exec(presentation);
  if (!m) return null;
  const n = Number(m[1].replace(",", "."));
  return Number.isFinite(n) && n > 0 ? n : null;
}

function safeImageUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString().slice(0, 500) : null;
  } catch {
    return null;
  }
}

function bucketOf(qty: number): string {
  if (qty === 0) return "0";
  if (qty === 1) return "1";
  if (qty <= 5) return "2-5";
  if (qty <= 10) return "6-10";
  if (qty <= 50) return "11-50";
  return "51+";
}

export function detectPageSignals(html: string, rowMarkerCount?: number): PageSignals {
  const tail = html.slice(-4096);
  return {
    loginForm: LOGIN_FORM.test(html),
    challenge: CHALLENGE.test(html),
    complete: /<\/html\s*>\s*$/i.test(tail),
    rowMarkerCount: rowMarkerCount ?? (html.match(ROW_MARKER) ?? []).length,
    bytes: html.length,
  };
}

/**
 * Parse the portal page. Never throws for bad content; structural problems are
 * reported through `signals`, `issues` and `rowsFound` for the validator.
 */
export function parseEclipseCatalog(
  html: string,
  opts: { maxReportedQty: number }
): ParsedCatalog {
  const items: SupplierCatalogItem[] = [];
  const issues: ParseIssue[] = [];
  const seen = new Map<string, number>();
  const attributeCoverage: Record<string, number> = {};
  const qtys: number[] = [];
  let rowsFound = 0;
  let sizesParsed = 0;
  let pricesParsed = 0;

  TR_TAG.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TR_TAG.exec(html)) !== null) {
    const attrs = parseAttributes(m[1] ?? "");
    const classes = (attrs.get("class") ?? "").split(/\s+/);
    if (!classes.includes(ECLIPSE_ROW_CLASS)) continue;

    rowsFound += 1;
    const row = rowsFound;
    for (const name of attrs.keys()) {
      if (name.startsWith("data-")) attributeCoverage[name] = (attributeCoverage[name] ?? 0) + 1;
    }

    const rawId = attrs.get("data-id")?.trim();
    if (!rawId) {
      issues.push({ row, external_id: null, code: "missing_id" });
      continue;
    }
    if (!EXTERNAL_ID.test(rawId)) {
      issues.push({ row, external_id: null, code: "invalid_id" });
      continue;
    }
    seen.set(rawId, (seen.get(rawId) ?? 0) + 1);

    const name = clean(attrs.get("data-t"), 300);
    if (!name) {
      issues.push({ row, external_id: rawId, code: "missing_name" });
      continue;
    }

    const rawQty = attrs.get("data-max")?.trim();
    if (rawQty === undefined || rawQty === "") {
      issues.push({ row, external_id: rawId, code: "missing_quantity" });
      continue;
    }
    if (!QUANTITY.test(rawQty)) {
      // Negative, decimal, "∞", "N/A"... none of them can be read as stock.
      issues.push({ row, external_id: rawId, code: "invalid_quantity" });
      continue;
    }
    const qty = Number(rawQty);
    if (qty > opts.maxReportedQty) {
      issues.push({ row, external_id: rawId, code: "quantity_too_large" });
      continue;
    }

    const rawPrice = attrs.get("data-p")?.trim();
    let cost: number | null = null;
    if (rawPrice) {
      if (PRICE.test(rawPrice)) {
        cost = Number(rawPrice);
        pricesParsed += 1;
      } else {
        // A bad price never invalidates availability; the cost is just unknown.
        issues.push({ row, external_id: rawId, code: "invalid_price" });
      }
    }

    const presentation = clean(attrs.get("data-ml"), 60);
    const sizeMl = parseSizeMl(presentation);
    if (sizeMl !== null) sizesParsed += 1;

    const year = attrs.get("data-anio")?.trim();

    items.push({
      external_id: rawId,
      name,
      brand: clean(attrs.get("data-marca"), 120),
      presentation,
      size_ml: sizeMl,
      image_url: safeImageUrl(clean(attrs.get("data-img"), 500)),
      gender: clean(attrs.get("data-gen"), 16),
      release_year: year && YEAR.test(year) ? Number(year) : null,
      category_group: clean(attrs.get("data-grupo"), 32),
      cost_price: cost,
      reported_qty: qty,
    });
    qtys.push(qty);
  }

  const duplicateIds = [...seen.entries()].filter(([, n]) => n > 1).map(([id]) => id);

  const buckets: Record<string, number> = {};
  for (const q of qtys) buckets[bucketOf(q)] = (buckets[bucketOf(q)] ?? 0) + 1;

  const structure: CatalogStructure = {
    attributeCoverage,
    quantity: {
      zero: qtys.filter((q) => q === 0).length,
      min: qtys.length ? Math.min(...qtys) : null,
      max: qtys.length ? Math.max(...qtys) : null,
      distinctValues: new Set(qtys).size,
      buckets,
    },
    sizesParsed,
    pricesParsed,
  };

  return {
    items,
    issues,
    rowsFound,
    duplicateIds,
    signals: detectPageSignals(html),
    structure,
  };
}
