import type { ComboItem } from "@/types/product";

/** The database's bounds (admin_set_combo_items). */
export const COMBO_MIN_PERFUMES = 2;
export const COMBO_MAX_PERFUMES = 12;

export interface ComboCapacity {
  /** Combos of this size the current pools can pour (the perfume that runs out first). */
  units: number;
  /** The perfume that limits it; null when there are no perfumes or no valid size. */
  limiting: ComboItem | null;
}

/**
 * How many combos of `sizeMl` (ml of EACH perfume) the pools can pour, and which
 * perfume is the bottleneck. Same rule as `availableUnits` and the database.
 */
export function comboCapacity(items: readonly ComboItem[], sizeMl: number): ComboCapacity {
  if (items.length === 0 || !Number.isFinite(sizeMl) || sizeMl <= 0) {
    return { units: 0, limiting: null };
  }
  let limiting = items[0];
  let units = Number.POSITIVE_INFINITY;
  for (const item of items) {
    const pool = Number.isFinite(item.poolMl) && item.poolMl > 0 ? item.poolMl : 0;
    const u = Math.floor(pool / sizeMl);
    if (u < units) {
      units = u;
      limiting = item;
    }
  }
  return { units, limiting };
}

/** Client-side check mirroring the RPC, so the admin sees the problem before saving. */
export function validateComboSelection(ids: readonly string[], comboProductId: string): string | null {
  if (ids.length < COMBO_MIN_PERFUMES || ids.length > COMBO_MAX_PERFUMES) {
    return `Un combo necesita entre ${COMBO_MIN_PERFUMES} y ${COMBO_MAX_PERFUMES} perfumes.`;
  }
  if (new Set(ids).size !== ids.length) return "Un perfume no puede repetirse en el mismo combo.";
  if (ids.includes(comboProductId)) return "Un combo no puede contenerse a sí mismo.";
  return null;
}

/**
 * Spanish message for an `admin_set_combo_items` failure. The RPC raises
 * English diagnostics; the admin reads Spanish. Unknown errors keep a generic
 * message (the raw text goes to the console, never to the screen).
 */
export function comboSaveErrorMessage(raw: string | null | undefined): string {
  const msg = raw ?? "";
  if (/Insufficient privilege/i.test(msg)) return "Solo un administrador puede editar combos.";
  if (/between 2 and 12/i.test(msg)) {
    return `Un combo necesita entre ${COMBO_MIN_PERFUMES} y ${COMBO_MAX_PERFUMES} perfumes.`;
  }
  if (/appear twice/i.test(msg)) return "Un perfume no puede repetirse en el mismo combo.";
  if (/cannot contain itself/i.test(msg)) return "Un combo no puede contenerse a sí mismo.";
  if (/has no variants yet/i.test(msg)) {
    return "Este producto todavía no tiene variantes. Crea primero su variante «Combo de decants».";
  }
  if (/not "Combo de decants"/i.test(msg)) {
    return "Este producto tiene variantes que no son «Combo de decants». Un combo solo puede vender variantes de combo.";
  }
  if (/cannot be nested|combos themselves/i.test(msg)) return "Un combo no puede incluir otro combo.";
  if (/Unknown perfume/i.test(msg)) return "Uno de los perfumes elegidos ya no existe. Recarga la página.";
  if (/admin_set_combo_items|Could not find the function/i.test(msg)) {
    return "La función de combos no está disponible (¿falta aplicar la migración 20261127000300?).";
  }
  return "No se pudieron guardar los perfumes del combo. Intenta de nuevo.";
}
