import { formatColones, formatCount } from "./format";
import type { PurchaseMetric, PurchaseTier } from "./types";

/**
 * Display helpers for the purchase-bonus tiers. The database applies the rule
 * (giveaway_compute_result); this mirrors its tier lookup so the admin form and
 * the public page describe it exactly ("2–3 compras → 8 participaciones").
 *
 * A tier applies from its `minValue` up to the next tier's `minValue - 1`; the
 * highest tier is open-ended. Values are whole numbers (orders, colones, XP).
 */

export interface TierRange {
  from: number;
  /** Inclusive; null = and above. */
  to: number | null;
  entries: number;
}

export function tierRanges(tiers: readonly PurchaseTier[]): TierRange[] {
  const sorted = [...tiers].sort((a, b) => a.minValue - b.minValue);
  return sorted.map((tier, i) => ({
    from: tier.minValue,
    to: i + 1 < sorted.length ? sorted[i + 1].minValue - 1 : null,
    entries: tier.entries,
  }));
}

/** Bonus entries for a metric value — mirrors the SQL lookup + cap. */
export function bonusEntriesFor(
  value: number,
  tiers: readonly PurchaseTier[],
  maxEntries: number | null
): number {
  let best: PurchaseTier | null = null;
  for (const tier of tiers) {
    if (tier.minValue <= value && (best === null || tier.minValue > best.minValue)) best = tier;
  }
  if (!best) return 0;
  return maxEntries === null ? best.entries : Math.min(best.entries, maxEntries);
}

/** Problems with a tier list, in Spanish (empty = valid). Mirrors the SQL checks. */
export function tierProblems(tiers: readonly PurchaseTier[]): string[] {
  const problems: string[] = [];
  if (tiers.length > 20) problems.push("Máximo 20 niveles.");
  let previous = 0;
  tiers.forEach((tier, i) => {
    if (!Number.isInteger(tier.minValue) || tier.minValue < 1 || tier.minValue > 1_000_000_000) {
      problems.push(`Nivel ${i + 1}: el mínimo debe ser un entero de 1 en adelante.`);
    } else if (tier.minValue <= previous) {
      problems.push(`Nivel ${i + 1}: el mínimo debe ser mayor que el del nivel anterior.`);
    }
    if (!Number.isInteger(tier.entries) || tier.entries < 1 || tier.entries > 100_000) {
      problems.push(`Nivel ${i + 1}: las participaciones deben ser un entero entre 1 y 100 000.`);
    }
    previous = Math.max(previous, tier.minValue);
  });
  return problems;
}

const UNIT: Record<PurchaseMetric, [string, string]> = {
  order_count: ["compra", "compras"],
  order_amount: ["", ""],
  order_xp: ["XP", "XP"],
};

function formatValue(metric: PurchaseMetric, value: number): string {
  return metric === "order_amount" ? formatColones(value) : formatCount(value);
}

/** "1 compra", "2–3 compras", "7+ compras", "₡25 000 – ₡49 999", "₡100 000 o más". */
export function describeTierRange(metric: PurchaseMetric, range: TierRange): string {
  const [one, many] = UNIT[metric];
  const unit = (n: number) => (metric === "order_amount" ? "" : ` ${n === 1 ? one : many}`);
  if (range.to === null) {
    return metric === "order_amount"
      ? `${formatValue(metric, range.from)} o más`
      : `${formatValue(metric, range.from)}+${unit(2)}`;
  }
  if (range.to === range.from) return `${formatValue(metric, range.from)}${unit(range.from)}`;
  return metric === "order_amount"
    ? `${formatValue(metric, range.from)} – ${formatValue(metric, range.to)}`
    : `${formatValue(metric, range.from)}–${formatValue(metric, range.to)}${unit(range.to)}`;
}
