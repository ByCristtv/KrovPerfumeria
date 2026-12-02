"use client";

import type { CartAvailabilityNotice as Notice } from "@/lib/cart/applyAvailability";

/**
 * What changed in the cart since the items were added (see
 * useCartRevalidation). Shown once, above the lines, in the storefront's quiet
 * panel style; nothing here is an error the customer caused.
 */
export default function CartAvailabilityNotice({
  notices,
  onDismiss,
}: {
  notices: Notice[];
  onDismiss: () => void;
}) {
  if (notices.length === 0) return null;
  return (
    <div role="status" className="mb-6 border border-krov-blood/40 bg-krov-blood/[0.06] px-4 py-3.5">
      <p className="text-[10px] uppercase tracking-[0.24em] text-krov-rose">Actualizamos tu carrito</p>
      <ul className="mt-2 space-y-1 text-[13px] leading-relaxed text-krov-ash">
        {notices.map((n) => (
          <li key={n.variant_id}>
            {n.kind === "removed"
              ? `${n.product_name} ya no está disponible y se retiró del carrito.`
              : `${n.product_name}: solo quedan ${n.quantity} ${n.quantity === 1 ? "unidad" : "unidades"}; ajustamos la cantidad.`}
          </li>
        ))}
      </ul>
      <button
        type="button"
        onClick={onDismiss}
        className="mt-2.5 text-[10px] uppercase tracking-[0.22em] text-krov-dust underline-offset-4 hover:text-krov-bone hover:underline"
      >
        Entendido
      </button>
    </div>
  );
}
