"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useCartStore } from "@/store/useCartStore";
import * as CartAPI from "@/services/cartService";
import {
  applyCartAvailability,
  type CartAvailabilityNotice,
} from "@/lib/cart/applyAvailability";
import type { CartLineAvailability } from "@/lib/cart/availability";

/**
 * Revalidate the cart against the server when the page opens (and whenever the
 * SET of products in it changes), then clamp it and say what changed.
 *
 * Used by /cart and /checkout so a sold-out or reduced line (own stock, decant
 * liquid, or supplier units that were sold elsewhere since the item was added)
 * is visible before paying. A failed request changes nothing: place_order
 * still refuses what cannot be sold.
 */
export function useCartRevalidation(): {
  notices: CartAvailabilityNotice[];
  dismiss: () => void;
  checking: boolean;
} {
  const cart = useCartStore((s) => s.cart);
  const [notices, setNotices] = useState<CartAvailabilityNotice[]>([]);
  const [checking, setChecking] = useState(false);
  const lastKey = useRef<string | null>(null);

  // Re-run when products enter or leave the cart, not on every +/- tap.
  const key = useMemo(
    () => [...new Set(cart.map((i) => i.variant_id))].sort().join(","),
    [cart]
  );

  useEffect(() => {
    if (!key || key === lastKey.current) return;
    lastKey.current = key;
    const controller = new AbortController();

    (async () => {
      setChecking(true);
      try {
        const items = useCartStore.getState().cart.map((i) => ({ variant_id: i.variant_id, quantity: i.quantity }));
        const res = await fetch("/api/cart/validate", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ items }),
          signal: controller.signal,
        });
        if (!res.ok) return;
        const { lines } = (await res.json()) as { lines: CartLineAvailability[] };
        const current = useCartStore.getState().cart;
        const result = applyCartAvailability(current, lines ?? []);
        if (result.changed) {
          useCartStore.getState().setCart(result.cart);
          const userId = await CartAPI.getAuthUserId().catch(() => null);
          if (userId) await CartAPI.syncCartToDB(userId, result.cart).catch(() => undefined);
        }
        if (result.notices.length > 0) setNotices(result.notices);
      } catch {
        // Network/abort: leave the cart alone; checkout re-validates anyway.
      } finally {
        if (!controller.signal.aborted) setChecking(false);
      }
    })();

    return () => controller.abort();
  }, [key]);

  return { notices, dismiss: () => setNotices([]), checking };
}
