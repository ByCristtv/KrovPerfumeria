/**
 * Mapping SUGGESTIONS for the admin panel: which KROV bottle a supplier product
 * probably is. Suggestions only - nothing here creates a mapping. The admin
 * confirms a specific pair through admin_confirm_supplier_mapping, which also
 * re-checks the size in the database.
 *
 * Deliberately conservative, because a wrong mapping sells the wrong bottle:
 *   - the brand must match (normalized) or nothing is suggested;
 *   - a known supplier size must equal the KROV size exactly;
 *   - the name is compared as normalized token sets (Jaccard), with
 *     concentration words folded (eau de parfum -> edp ...), and a suggestion
 *     needs at least MIN_SCORE;
 *   - ties and near-ties are flagged as ambiguous, so the admin looks twice.
 */

export interface MatchableSupplierProduct {
  name: string;
  brand: string | null;
  size_ml: number | null;
}

export interface MatchableVariant {
  variant_id: string;
  product_name: string;
  brand_name: string | null;
  size_ml: number;
  product_type: string;
}

export interface MatchSuggestion {
  variant_id: string;
  /** 0-100. */
  score: number;
  /** Another candidate scored within AMBIGUITY_MARGIN of this one. */
  ambiguous: boolean;
}

export const MIN_SCORE = 50;
export const AMBIGUITY_MARGIN = 10;
const MAX_SUGGESTIONS = 3;

const PHRASES: Array<[RegExp, string]> = [
  [/\beau de parfum\b/g, "edp"],
  [/\beau de toilette\b/g, "edt"],
  [/\beau de cologne\b/g, "edc"],
  [/\bextrait de parfum\b/g, "extrait"],
  [/\bpour homme\b/g, "homme"],
  [/\bpour femme\b/g, "femme"],
];

/** Lower-case, accents and punctuation removed, concentration phrases folded. */
export function normalizeText(value: string | null | undefined): string {
  let s = (value ?? "")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  for (const [re, to] of PHRASES) s = s.replace(re, to);
  return s.replace(/\s+/g, " ").trim();
}

function tokens(value: string, drop: ReadonlySet<string>): Set<string> {
  return new Set(
    normalizeText(value)
      .split(" ")
      .filter((t) => t && !drop.has(t) && !/^\d+\s*ml$/.test(t) && t !== "ml")
  );
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter += 1;
  return inter / (a.size + b.size - inter);
}

export function brandsMatch(a: string | null, b: string | null): boolean {
  const x = normalizeText(a);
  const y = normalizeText(b);
  return !!x && !!y && (x === y || x.replace(/ /g, "") === y.replace(/ /g, ""));
}

export function suggestMatches(
  product: MatchableSupplierProduct,
  variants: readonly MatchableVariant[]
): MatchSuggestion[] {
  const scored: Array<{ variant_id: string; score: number }> = [];
  for (const v of variants) {
    if (v.product_type !== "full_size" && v.product_type !== "set") continue;
    if (!brandsMatch(product.brand, v.brand_name)) continue;
    if (product.size_ml !== null && Number(v.size_ml) !== Number(product.size_ml)) continue;

    // Brand words are already matched; they must not inflate the name score.
    const brandWords = new Set(normalizeText(product.brand).split(" "));
    const score = Math.round(
      jaccard(tokens(product.name, brandWords), tokens(v.product_name, brandWords)) * 100
    );
    if (score >= MIN_SCORE) scored.push({ variant_id: v.variant_id, score });
  }

  scored.sort((a, b) => b.score - a.score || (a.variant_id < b.variant_id ? -1 : 1));
  const top = scored.slice(0, MAX_SUGGESTIONS);
  return top.map((s, i) => ({
    ...s,
    ambiguous: top.some((o, j) => j !== i && Math.abs(o.score - s.score) <= AMBIGUITY_MARGIN),
  }));
}
