"use client";

import Link from "next/link";
import { useTransition } from "react";
import { markSupplierAllocationFulfilledAction } from "@/app/admin/proveedores/actions";
import { formatPrice } from "@/lib/format";
import { ALLOCATION_STATUS_LABEL } from "@/lib/suppliers/labels";
import { confirmAction, showConnectionError, showResult } from "./feedback";

export interface AllocationTableRow {
  id: string;
  status: string;
  quantity: number;
  unitPrice: number | null;
  reservedAt: string;
  lastChange: string;
  releaseReason: string | null;
  orderId: string | null;
  orderNumber: number | null;
  orderStatus: string | null;
  paymentStatus: string | null;
  product: string;
  supplierProduct: string;
}

const STATUS_TONE: Record<string, string> = {
  reserved: "text-amber-300",
  confirmed: "text-krov-blush",
  fulfilled: "text-emerald-300",
  released: "text-krov-ash",
  cancelled: "text-red-300",
};

/**
 * Supplier-backed reservations of KROV orders. "Marcar como pedido" records
 * that the admin bought the units from the supplier; it never touches KROV
 * stock. Releases happen only through the order lifecycle (deny / refund /
 * abandoned checkout), so they are not offered as a button.
 */
export default function SupplierAllocationsTable({ rows }: { rows: AllocationTableRow[] }) {
  const [pending, start] = useTransition();

  if (rows.length === 0) {
    return <p className="border border-krov-smoke px-4 py-10 text-center text-sm text-krov-ash">Todavía no hay reservas con stock del proveedor.</p>;
  }

  return (
    <div className="overflow-x-auto border border-krov-smoke">
      <table className="w-full min-w-[48rem] text-left text-sm">
        <thead className="bg-krov-coal text-[10px] uppercase tracking-[0.18em] text-krov-ash">
          <tr>
            <th className="px-3 py-2.5">Pedido</th>
            <th className="px-3 py-2.5">Producto</th>
            <th className="px-3 py-2.5">Uds.</th>
            <th className="px-3 py-2.5">Estado</th>
            <th className="px-3 py-2.5">Fechas</th>
            <th className="px-3 py-2.5" />
          </tr>
        </thead>
        <tbody className="divide-y divide-krov-smoke">
          {rows.map((r) => (
            <tr key={r.id} className="align-top">
              <td className="px-3 py-3">
                {r.orderId ? (
                  <Link href={`/admin/orders/${r.orderId}`} className="text-krov-bone underline-offset-4 hover:underline">
                    #{r.orderNumber}
                  </Link>
                ) : (
                  "—"
                )}
                <p className="text-[11px] text-krov-ash">
                  {r.orderStatus ?? "—"} · {r.paymentStatus ?? "—"}
                </p>
              </td>
              <td className="px-3 py-3">
                <p className="text-krov-bone">{r.product}</p>
                <p className="text-[11px] text-krov-ash">Proveedor: {r.supplierProduct}</p>
              </td>
              <td className="px-3 py-3 tabular-nums text-krov-bone">
                {r.quantity}
                {r.unitPrice !== null && <p className="text-[11px] text-krov-ash">{formatPrice(r.unitPrice)} c/u</p>}
              </td>
              <td className={`px-3 py-3 text-xs ${STATUS_TONE[r.status] ?? "text-krov-ash"}`}>
                {ALLOCATION_STATUS_LABEL[r.status] ?? r.status}
                {r.releaseReason && <p className="text-[11px] text-krov-dust">{r.releaseReason}</p>}
              </td>
              <td className="px-3 py-3 text-[11px] text-krov-ash">
                <p>Reservado: {r.reservedAt}</p>
                <p>Último cambio: {r.lastChange}</p>
              </td>
              <td className="px-3 py-3">
                {(r.status === "reserved" || r.status === "confirmed") && r.orderStatus !== "denied" && (
                  <button
                    type="button"
                    disabled={pending}
                    className="border border-krov-smoke px-2 py-1 text-[11px] uppercase tracking-wide text-krov-bone hover:bg-krov-graphite disabled:opacity-50"
                    onClick={async () => {
                      const ok = await confirmAction(
                        "Marcar como pedido al proveedor",
                        r.status === "reserved"
                          ? "El pedido aún no figura como pagado. ¿Ya compraste estas unidades al proveedor?"
                          : "¿Ya compraste estas unidades al proveedor? No cambia el stock propio.",
                        "Marcar"
                      );
                      if (!ok) return;
                      start(async () => {
                        try {
                          showResult(await markSupplierAllocationFulfilledAction(r.id));
                        } catch {
                          showConnectionError();
                        }
                      });
                    }}
                  >
                    Marcar como pedido
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
