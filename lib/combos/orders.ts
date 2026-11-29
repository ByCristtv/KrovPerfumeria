/**
 * What to pour for a combo line, read from the order's own snapshot
 * (`order_combo_deductions`), never from the combo's CURRENT perfume list: the
 * combo may have been edited since the order was placed.
 */

/** One `order_combo_deductions` row as the order views and e-mails select it. */
export interface ComboDeductionRow {
  combo_variant_id: string;
  source_name: string;
  source_brand: string | null;
  ml_per_unit: number | string;
  quantity: number;
}

/** One perfume to pour for a combo line. */
export interface ComboPour {
  name: string;
  brand: string | null;
  /** ml of this perfume per combo unit. */
  mlPerUnit: number;
}

const collator = new Intl.Collator("es", { sensitivity: "base", numeric: true });

/**
 * The perfumes poured for the combo variant `variantId` in this order, one entry
 * per perfume (a variant ordered on two lines records each perfume twice), in a
 * stable alphabetical order. Empty when the order holds no snapshot for it.
 */
export function comboPoursFor(
  deductions: readonly ComboDeductionRow[] | null | undefined,
  variantId: string | null | undefined
): ComboPour[] {
  if (!deductions || !variantId) return [];
  const seen = new Map<string, ComboPour>();
  for (const row of deductions) {
    if (row.combo_variant_id !== variantId) continue;
    const key = `${row.source_brand ?? ""}\u0000${row.source_name}`;
    if (!seen.has(key)) {
      seen.set(key, {
        name: row.source_name,
        brand: row.source_brand,
        mlPerUnit: Number(row.ml_per_unit),
      });
    }
  }
  return [...seen.values()].sort(
    (a, b) => collator.compare(a.brand ?? "", b.brand ?? "") || collator.compare(a.name, b.name)
  );
}

/** "Versace — Eros Flame" (or just the name when the brand is unknown). */
export function comboPourLabel(pour: ComboPour): string {
  return pour.brand ? `${pour.brand} — ${pour.name}` : pour.name;
}
