import { BaseCartItem, CartLineItem } from "@/types/product";

export type CartItemPayload = Omit<CartLineItem, "quantity">;

/** Nested cart_items → variant → product join shape consumed by cartService. */
export interface DbCartQueryResponse {
  quantity: BaseCartItem["quantity"];
  variant: {
    id: string;
    price: number;
    offer_price: number | null;
    is_on_offer: boolean;
    stock: number;
    size_ml: number;
    product_type: string;
    product: {
      id: string;
      name: string;
      /** Shared decant pool in ml — the stock of this product's plain decants. */
      decant_stock_ml: number | null;
      product_images: { url: string }[];
    } | null;
  } | null;
}