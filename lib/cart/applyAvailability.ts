import type { CartLineItem } from "@/types/product";
import type { CartLineAvailability } from "./availability";

/**
 * Apply a server revalidation to the local cart. Pure, so the rules are tested
 * once and the hook stays a thin effect:
 *
 *   available = 0          -> the line is removed, and the customer is TOLD
 *   quantity > available   -> the quantity is lowered to what is available, told
 *   otherwise              -> only the line's cap (stock / supplier_units) is
 *                             refreshed, silently
 *
 * Nothing is ever substituted and no quantity is ever raised. A line the
 * server did not answer for is left exactly as it was (the server, not a
 * missing answer, decides availability).
 */

export interface CartAvailabilityNotice {
  variant_id: string;
  product_name: string;
  kind: "removed" | "reduced";
  /** The new quantity for "reduced". */
  quantity?: number;
}

export function applyCartAvailability(
  cart: readonly CartLineItem[],
  lines: readonly CartLineAvailability[]
): { cart: CartLineItem[]; notices: CartAvailabilityNotice[]; changed: boolean } {
  const byId = new Map(lines.map((l) => [l.variant_id, l]));
  const next: CartLineItem[] = [];
  const notices: CartAvailabilityNotice[] = [];
  let changed = false;

  for (const item of cart) {
    const answer = byId.get(item.variant_id);
    if (!answer) {
      next.push(item);
      continue;
    }
    if (answer.available <= 0) {
      notices.push({ variant_id: item.variant_id, product_name: item.product_name, kind: "removed" });
      changed = true;
      continue;
    }
    const quantity = Math.min(item.quantity, answer.available);
    if (quantity < item.quantity) {
      notices.push({ variant_id: item.variant_id, product_name: item.product_name, kind: "reduced", quantity });
    }
    const updated: CartLineItem = {
      ...item,
      quantity,
      stock: answer.available,
      supplier_units: answer.supplier_units,
    };
    if (
      updated.quantity !== item.quantity ||
      updated.stock !== item.stock ||
      (updated.supplier_units ?? 0) !== (item.supplier_units ?? 0)
    ) {
      changed = true;
    }
    next.push(updated);
  }

  return { cart: changed ? next : [...cart], notices, changed };
}
