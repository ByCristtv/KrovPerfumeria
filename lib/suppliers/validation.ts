import type {
  ParsedCatalog,
  PreviousSnapshot,
  QuarantineReason,
  SupplierCatalogItem,
  SyncConfig,
} from "./types";

/**
 * Is a parsed supplier catalog safe to apply?
 *
 * Three verdicts, in order of severity:
 *
 *   reject      the page is not a usable catalog at all (login page, challenge,
 *               truncated body, structure changed). The run FAILS; nothing is
 *               stored. `rejectCode` says why.
 *   quarantine  it looks like a catalog but something is suspicious (size jump,
 *               mass zeroing, duplicates, too many bad rows). It is stored for
 *               review and NOT applied.
 *   apply       clean. The database re-checks the same rules before applying
 *               (apply_supplier_snapshot), so a bug here cannot wipe the catalog.
 *
 * Whatever the verdict, a failed check never reads as "the supplier is out of
 * stock": the last applied catalog stays exactly as it was, and the storefront
 * stops selling on it by itself once it is older than max_snapshot_age_minutes.
 *
 * All thresholds come from the suppliers row (SyncConfig), none is hard-coded
 * to a catalog size.
 */

export type RejectCode =
  | "session_expired"
  | "blocked"
  | "truncated_response"
  | "structure_changed"
  | "unparsed_rows";

export type ValidationVerdict =
  | { verdict: "apply"; reasons: []; warnings: string[] }
  | { verdict: "quarantine"; reasons: QuarantineReason[]; warnings: string[] }
  | { verdict: "reject"; rejectCode: RejectCode; detail: string; warnings: string[] };

/** Mapped products with stock must be at least this many to judge mass zeroing. */
export const MASS_ZERO_MIN_SAMPLE = 5;
/** Row-count changes above this share are reported as a warning (not blocking). */
export const SIZE_CHANGE_WARNING_PCT = 3;

function normalizeKey(item: SupplierCatalogItem): string {
  const norm = (s: string | null) =>
    (s ?? "")
      .normalize("NFD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  return `${norm(item.brand)}|${norm(item.name)}|${item.size_ml ?? norm(item.presentation)}`;
}

/** Groups of different supplier ids that describe the same product. */
export function findDuplicateProducts(items: readonly SupplierCatalogItem[]): string[][] {
  const groups = new Map<string, string[]>();
  for (const item of items) {
    const key = normalizeKey(item);
    const list = groups.get(key) ?? [];
    list.push(item.external_id);
    groups.set(key, list);
  }
  return [...groups.values()].filter((ids) => new Set(ids).size > 1);
}

export function validateSnapshot(
  parsed: ParsedCatalog,
  config: SyncConfig,
  previous: PreviousSnapshot
): ValidationVerdict {
  const warnings: string[] = [];
  const { signals } = parsed;

  // ── Reject: not a catalog page ────────────────────────────────────────────
  if (signals.challenge) {
    return { verdict: "reject", rejectCode: "blocked", detail: "The portal returned a challenge page.", warnings };
  }
  if (signals.loginForm && parsed.rowsFound === 0) {
    return { verdict: "reject", rejectCode: "session_expired", detail: "The portal returned its login page.", warnings };
  }
  if (!signals.complete) {
    return {
      verdict: "reject",
      rejectCode: "truncated_response",
      detail: "The HTML does not end with </html>; the response looks incomplete.",
      warnings,
    };
  }
  if (parsed.rowsFound === 0 && signals.rowMarkerCount === 0) {
    return {
      verdict: "reject",
      rejectCode: "structure_changed",
      detail: "No catalog rows were found on an otherwise complete page.",
      warnings,
    };
  }
  if (signals.rowMarkerCount > parsed.rowsFound) {
    return {
      verdict: "reject",
      rejectCode: "unparsed_rows",
      detail: `${signals.rowMarkerCount - parsed.rowsFound} row marker(s) could not be read as rows.`,
      warnings,
    };
  }

  // ── Quarantine: suspicious catalog ────────────────────────────────────────
  const reasons: QuarantineReason[] = [];
  const valid = parsed.items.length;
  const blockingIssues = parsed.issues.filter((i) => i.code !== "invalid_price").length;

  if (parsed.duplicateIds.length > 0) reasons.push("duplicate_ids");
  if (parsed.rowsFound === 0) {
    reasons.push("empty_catalog");
  } else if ((blockingIssues * 100) / parsed.rowsFound > config.max_invalid_row_pct) {
    reasons.push("invalid_rows");
  }
  if (valid < config.min_catalog_rows) reasons.push("catalog_too_small");

  const prevCount = previous.row_count;
  if (prevCount !== null && prevCount > 0) {
    if (valid < prevCount * (1 - config.max_catalog_drop_pct / 100)) reasons.push("catalog_shrank");
    if (valid > prevCount * (1 + config.max_catalog_growth_pct / 100)) reasons.push("catalog_grew");
    const changePct = (Math.abs(valid - prevCount) * 100) / prevCount;
    if (changePct > SIZE_CHANGE_WARNING_PCT) {
      warnings.push(`catalog_size_changed:${prevCount}->${valid}`);
    }

    const prevListed = previous.items.length;
    if (prevListed > 0 && valid > 0) {
      const prevZeroShare = (previous.items.filter((p) => p.qty === 0).length * 100) / prevListed;
      const newZeroShare = (parsed.items.filter((i) => i.reported_qty === 0).length * 100) / valid;
      if (newZeroShare - prevZeroShare > config.max_zero_share_increase_pts) reasons.push("zero_share_jump");
    }
  }

  const current = new Map(parsed.items.map((i) => [i.external_id, i.reported_qty]));
  const mappedStocked = previous.items.filter((p) => p.mapped && p.qty > 0);
  if (mappedStocked.length >= MASS_ZERO_MIN_SAMPLE) {
    const zeroed = mappedStocked.filter((p) => (current.get(p.external_id) ?? 0) === 0).length;
    if ((zeroed * 100) / mappedStocked.length > config.max_mapped_zeroed_pct) reasons.push("mapped_mass_zero");
  }

  // ── Warnings: worth a look, never blocking ────────────────────────────────
  const dupProducts = findDuplicateProducts(parsed.items);
  if (dupProducts.length > 0) warnings.push(`duplicate_products:${dupProducts.length}`);
  const badPrices = parsed.issues.filter((i) => i.code === "invalid_price").length;
  if (badPrices > 0) warnings.push(`invalid_prices:${badPrices}`);
  const noPrice = parsed.items.filter((i) => i.cost_price === null).length;
  if (noPrice > 0) warnings.push(`missing_prices:${noPrice}`);
  const noSize = parsed.items.filter((i) => i.size_ml === null).length;
  if (noSize > 0) warnings.push(`unparsed_sizes:${noSize}`);
  if (blockingIssues > 0) warnings.push(`invalid_rows:${blockingIssues}`);
  if (signals.loginForm) warnings.push("login_form_present");

  if (reasons.length > 0) return { verdict: "quarantine", reasons, warnings };
  return { verdict: "apply", reasons: [], warnings };
}
