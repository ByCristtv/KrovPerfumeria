import { supabase } from "../lib/supabase/client";
import { CartLineItem } from "@/types/product";
import { DbCartQueryResponse } from "@/types/cart";
import { isDecantCombo, sellableUnits, supplierUnits } from "@/lib/stock";
import {
  fetchSupplierOffers,
  supplierCandidateIds,
  type SupplierOffersByVariant,
} from "@/lib/suppliers/storefront";
import {
  fetchComboItems,
  withComboStock,
  type ComboItemsByProduct,
} from "@/lib/combos/components";

export async function getAuthUserId(): Promise<string | null> {
  const { data: { user } } = await supabase.auth.getUser();
  return user?.id ?? null;
}

export async function fetchCartFromDB(userId: string): Promise<CartLineItem[]> {
  const { data, error } = await supabase
  .from("cart_items")
  .select(`
    quantity,
    variant:product_variants (
      id,
      price,
      offer_price,
      is_on_offer,
      stock,
      size_ml,
      product_type,
      product:products!product_variants_product_id_fkey (
        id,
        name,
        decant_stock_ml,
        product_images (url)
      )
    )
  `)
  .eq("user_id", userId);

  if (error) {
  console.error("Error fetching cart:", error);
  throw error;
  }

  if (!data) return [];

  const dbItems = data as unknown as DbCartQueryResponse[];

  // Combos pour from their perfumes' pools: one lookup for every combo in the
  // cart, and none when there is no combo.
  const comboProductIds = dbItems.flatMap((item) =>
    item.variant?.product && isDecantCombo(item.variant.product_type)
      ? [item.variant.product.id]
      : []
  );
  const bottles = dbItems.flatMap((item) =>
    item.variant ? [{ id: item.variant.id, product_type: item.variant.product_type }] : []
  );
  const [comboItems, offers] = await Promise.all([
    fetchComboItems(comboProductIds),
    fetchSupplierOffers(supplierCandidateIds(bottles)),
  ]);

  return cartLinesFromDb(dbItems, comboItems, offers);
}

/**
 * Cart lines from the `cart_items` join. Rows whose variant or product is not
 * visible are dropped.
 *
 * `stock` is the line's SELLABLE units (the cart's quantity cap), computed by
 * the same rule as every product page (`availableUnits`), never the raw `stock`
 * column: that column is always 0 for decants and combos, whose units come
 * from decant pools. Copying it made "+" dead and re-adding the item zero the
 * line for every signed-in customer. Sellable supplier units (database-computed,
 * see lib/suppliers/storefront.ts) extend the cap of a bottle; checkout
 * re-decides authoritatively in place_order.
 */
export function cartLinesFromDb(
  rows: readonly DbCartQueryResponse[],
  comboItems: ComboItemsByProduct,
  offers: SupplierOffersByVariant = new Map()
): CartLineItem[] {
  const lines: CartLineItem[] = [];
  for (const item of rows) {
    const v = item.variant;
    const prod = v?.product;
    if (!v || !prod) continue;

    const stockable = withComboStock(
      {
        product_type: v.product_type,
        size_ml: v.size_ml,
        stock: v.stock,
        supplier_units: offers.get(v.id)?.units ?? 0,
      },
      comboItems.get(prod.id)
    );

    lines.push({
      variant_id: v.id,
      product_name: prod.name,
      product_type: v.product_type,
      size_ml: v.size_ml,
      price: v.is_on_offer && v.offer_price !== null ? v.offer_price : v.price,
      image_url: prod.product_images?.[0]?.url || "",
      quantity: item.quantity,
      stock: sellableUnits(stockable, prod.decant_stock_ml),
      supplier_units: supplierUnits(stockable),
    });
  }
  return lines;
}

export async function syncCartToDB(userId: string, cart: CartLineItem[]) {
  if (cart.length === 0) {
    await supabase.from("cart_items").delete().eq("user_id", userId);
    return;
  }

  await supabase.from("cart_items").upsert(
    cart.map((item) => ({
      user_id: userId,
      variant_id: item.variant_id,
      quantity: item.quantity,
    })),
    { onConflict: "user_id,variant_id" }
  );

  const variantIds = cart.map((i) => i.variant_id);
  await supabase
    .from("cart_items")
    .delete()
    .eq("user_id", userId)
    .not("variant_id", "in", `(${variantIds.join(",")})`);
}

export async function removeCartItemFromDB(userId: string, variantId: string) {
  await supabase
    .from("cart_items")
    .delete()
    .eq("user_id", userId)
    .eq("variant_id", variantId);
}

export async function upsertCartItemInDB(userId: string, variantId: string, quantity: number) {
  await supabase
    .from("cart_items")
    .upsert(
      { user_id: userId, variant_id: variantId, quantity },
      { onConflict: "user_id,variant_id" }
    );
}

export async function clearCartInDB(userId: string) {
  await supabase.from("cart_items").delete().eq("user_id", userId);
}