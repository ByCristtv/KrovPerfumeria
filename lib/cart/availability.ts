import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchComboItems, withComboStock } from "@/lib/combos/components";
import { isDecantCombo, sellableUnits, supplierUnits } from "@/lib/stock";
import { fetchSupplierOffers, supplierCandidateIds } from "@/lib/suppliers/storefront";

/**
 * Server-side cart revalidation: how many units of each cart line can be bought
 * RIGHT NOW, computed from the database with the same rules as the product
 * pages (own stock, decant pools, combos, supplier offers).
 *
 * The cart page and the checkout call this on load so a customer sees "only 1
 * left" or "no longer available" BEFORE paying, instead of a checkout error.
 * It is advisory: place_order re-decides everything under a lock, and the
 * client never sends a quantity cap the server trusts.
 */

export interface CartLineRequest {
  variant_id: string;
  quantity: number;
}

export type CartLineStatus = "ok" | "reduced" | "unavailable";

export interface CartLineAvailability {
  variant_id: string;
  /** Units purchasable now (own + supplier). 0 = cannot be bought. */
  available: number;
  /** How many of `available` come from the supplier. */
  supplier_units: number;
  status: CartLineStatus;
}

interface VariantRow {
  id: string;
  product_type: string;
  size_ml: number;
  stock: number;
  is_active: boolean;
  product: { id: string; is_active: boolean; decant_stock_ml: number } | null;
}

export async function resolveCartAvailability(
  client: SupabaseClient,
  lines: readonly CartLineRequest[]
): Promise<CartLineAvailability[]> {
  const ids = [...new Set(lines.map((l) => l.variant_id))];
  if (ids.length === 0) return [];

  // The anon/RLS client: a hidden product or inactive variant simply does not
  // come back, which reads as unavailable.
  const { data, error } = await client
    .from("product_variants")
    .select(
      "id, product_type, size_ml, stock, is_active, product:products!product_variants_product_id_fkey ( id, is_active, decant_stock_ml )"
    )
    .in("id", ids);
  if (error) throw new Error(`cart availability: ${error.message}`);

  const rows = (data ?? []) as unknown as VariantRow[];
  const comboProducts = rows.filter((r) => r.product && isDecantCombo(r.product_type)).map((r) => r.product!.id);
  const [combos, offers] = await Promise.all([
    fetchComboItems(comboProducts),
    fetchSupplierOffers(supplierCandidateIds(rows), client),
  ]);

  const byId = new Map(rows.map((r) => [r.id, r]));
  return lines.map((line) => {
    const row = byId.get(line.variant_id);
    if (!row || !row.is_active || !row.product || !row.product.is_active) {
      return { variant_id: line.variant_id, available: 0, supplier_units: 0, status: "unavailable" };
    }
    const variant = withComboStock(
      {
        product_type: row.product_type,
        size_ml: row.size_ml,
        stock: row.stock,
        supplier_units: offers.get(row.id)?.units ?? 0,
      },
      combos.get(row.product.id)
    );
    const available = sellableUnits(variant, row.product.decant_stock_ml);
    const status: CartLineStatus =
      available <= 0 ? "unavailable" : line.quantity > available ? "reduced" : "ok";
    return {
      variant_id: line.variant_id,
      available: Math.max(0, available),
      supplier_units: supplierUnits(variant),
      status,
    };
  });
}
