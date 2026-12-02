"use client";

import { useTransition, useEffect, useState } from "react";
import Swal from "sweetalert2";
import {
  advanceOrderStatusAction,
  denyOrderAction,
  markOrderPaidAction,
} from "../actions";
import { formatPrice } from "@/lib/format";
import AdminContainer from "@/components/admin/ui/AdminContainer";
import AdminPageHeader from "@/components/admin/ui/AdminPageHeader";
import { comboPourLabel, comboPoursFor, type ComboDeductionRow } from "@/lib/combos/orders";

interface OrderItem {
  id: string;
  variant_id: string | null;
  product_name: string;
  brand_name: string;
  product_type: string;
  size_ml: number;
  sku: string;
  quantity: number;
  unit_price: number;
  line_total: number;
}

interface OrderData {
  id: string;
  order_number: number;
  customer_name: string;
  customer_email: string | null;
  customer_phone: string;
  shipping_address: string;
  shipping_canton: string;
  shipping_district: string | null;
  shipping_province: string;
  shipping_reference: string | null;
  shipping_method: string | null;
  shipping_cost: number;
  subtotal: number;
  total: number;
  tax: number;
  discount: number;
  order_status: string;
  payment_status: string;
  payment_provider: string | null;
  payment_reference: string | null;
  paid_at: string | null;
  source: string;
  notes: string | null;
  created_at: string;
  updated_at: string;
  order_items: OrderItem[] | null;
  /** Snapshot of what each combo line poured (from place_order). */
  order_combo_deductions: ComboDeductionRow[] | null;
}

/** One supplier-backed reservation of an order line (supplier_allocations). */
export interface SupplierAllocationSummary {
  order_item_id: string;
  quantity: number;
  status: string;
}

interface Props {
  order: OrderData;
  /** Empty when the order has no supplier-backed units (or the migration is pending). */
  supplierAllocations?: SupplierAllocationSummary[];
}

const SUPPLIER_STATUS_TEXT: Record<string, string> = {
  reserved: "reservadas al proveedor (pago pendiente)",
  confirmed: "por pedir al proveedor",
  fulfilled: "ya pedidas al proveedor",
  released: "liberadas",
  cancelled: "pedidas al proveedor y luego canceladas: revisar",
};

/**
 * What to pour for a combo line, from the order's own snapshot (never the
 * combo's current list, which may have changed since).
 */
function ComboPourList({
  pours,
  quantity,
}: {
  pours: ReturnType<typeof comboPoursFor>;
  quantity: number;
}) {
  if (pours.length === 0) {
    return (
      <p className="mt-1 text-xs text-amber-300">
        Combo sin detalle de perfumes registrado en este pedido.
      </p>
    );
  }
  return (
    <div className="mt-1.5 border-l border-krov-blood/50 pl-2.5">
      <p className="text-[11px] uppercase tracking-wider text-krov-ash">
        Servir {quantity > 1 ? `${quantity} × ` : ""}
        {pours[0].mlPerUnit} ml de:
      </p>
      <ul className="text-xs text-krov-bone">
        {pours.map((p) => (
          <li key={comboPourLabel(p)}>{comboPourLabel(p)}</li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Admin order detail with action buttons.
 *
 * Actions are conditioned on current state:
 *   - markPaid    → only if payment_status='pending' AND order_status='pending'
 *                   (for offline SINPE/cash payments)
 *   - advance(received) → only if order_status='pending'
 *   - advance(shipped)  → only if order_status='received'
 *   - deny → any non-terminal state (not shipped, not already denied)
 *
 * Each action uses useTransition for loading state. All call the server
 * actions in ../actions.ts which handle RPC translation and revalidation.
 */
export default function AdminOrderDetail({ order, supplierAllocations = [] }: Props) {
  const supplierByItem = new Map(supplierAllocations.map((a) => [a.order_item_id, a]));
  const [isPending, startTransition] = useTransition();
  const [pageMounted, setPageMounted] = useState(false);

  useEffect(() => {
    // Trigger visibility after mount so transitions run on initial render
    const t = setTimeout(() => setPageMounted(true), 10);
    return () => clearTimeout(t);
  }, []);

  // Sequential index generator for staggered panels
  let panelIndex = 0;
  const nextIndex = () => panelIndex++;

  // ──────── Action handlers ────────

  function runMarkPaid() {
    startTransition(async () => {
      const confirm = await Swal.fire({
        title: "Verificar pago",
        html:
          '<p style="font-size:0.85rem;color:#666;margin-bottom:0.75rem">Úsalo cuando el cliente ya pagó por SINPE Móvil, transferencia o efectivo.</p>' +
          '<input id="swal-ref" class="swal2-input" placeholder="Referencia (SINPE/transferencia)">' +
          '<input id="swal-note" class="swal2-input" placeholder="Nota de pago (opcional)">',
        focusConfirm: false,
        showCancelButton: true,
        confirmButtonText: "Marcar pagado",
        cancelButtonText: "Cancelar",
        confirmButtonColor: "#ff4d74",
        preConfirm: () => ({
          reference:
            (document.getElementById("swal-ref") as HTMLInputElement | null)?.value ?? "",
          note:
            (document.getElementById("swal-note") as HTMLInputElement | null)?.value ?? "",
        }),
      });
      if (!confirm.isConfirmed) return;

      const { reference, note } = confirm.value as { reference: string; note: string };
      const result = await markOrderPaidAction(order.id, reference, note);
      await Swal.fire({
        icon: result.ok ? "success" : "error",
        title: result.ok ? "Pago registrado" : "No se pudo",
        text: result.message,
      });
    });
  }

  function runAdvance(to: "received" | "shipped") {
    startTransition(async () => {
      if (to === "shipped") {
        const confirm = await Swal.fire({
          title: "¿Marcar como enviado?",
          text: "Esta acción es definitiva — no podrás revertirla desde la UI.",
          icon: "question",
          showCancelButton: true,
          confirmButtonText: "Sí, marcar enviado",
          cancelButtonText: "No",
        });
        if (!confirm.isConfirmed) return;
      }

      const result = await advanceOrderStatusAction(order.id, to);
      await Swal.fire({
        icon: result.ok ? "success" : "error",
        title: result.ok ? "Estado actualizado" : "No se pudo actualizar",
        text: result.message,
        timer: result.ok ? 1800 : undefined,
        showConfirmButton: !result.ok,
      });
    });
  }

  function runDeny() {
    startTransition(async () => {
      const prompt = await Swal.fire({
        title: "Cancelar pedido",
        text: "Esta acción restaurará el stock y marcará el pedido como cancelado. Si el cliente ya pagó, también deberás procesar el reembolso desde Onvo.",
        icon: "warning",
        input: "textarea",
        inputLabel: "Razón (obligatorio)",
        inputPlaceholder: "Ej. cliente solicitó cancelación, sin stock, etc.",
        inputValidator: (value) => {
          if (!value || !value.trim()) return "Por favor proporciona una razón";
          if (value.length > 500) return "Máximo 500 caracteres";
          return null;
        },
        showCancelButton: true,
        confirmButtonText: "Cancelar pedido",
        cancelButtonText: "No, regresar",
        confirmButtonColor: "#dc2626",
      });
      if (!prompt.isConfirmed) return;

      const reason = (prompt.value as string).trim();
      const result = await denyOrderAction(order.id, reason);
      await Swal.fire({
        icon: result.ok ? "success" : "error",
        title: result.ok ? "Pedido cancelado" : "No se pudo cancelar",
        text: result.message,
      });
    });
  }

  // ──────── Derived button visibility ────────

  // Strict chronological state machine: payment is recorded BEFORE fulfilment
  // advances. This is not a stylistic choice — mark_order_paid() raises
  // "Order is in order_status=%; cannot mark as paid" once order_status leaves
  // 'pending', so letting an admin confirm receipt first strands the order as
  // permanently unpayable through the UI *and* through the RPC.
  const isPaid = order.payment_status === "paid";

  // Mirrors mark_order_paid()'s guard after migration 20260718000100: recording
  // payment is allowed while the order is non-terminal, because money arriving is
  // orthogonal to fulfilment progress.
  const canMarkPaid =
    order.payment_status === "pending" &&
    (order.order_status === "pending" || order.order_status === "received");

  // Forward-only guard: confirming receipt still requires payment first, so the
  // normal flow stays chronological and orders don't drift out of order.
  const canConfirm = order.order_status === "pending" && isPaid;
  const canShip = order.order_status === "received";
  const canDeny =
    order.order_status !== "shipped" && order.order_status !== "denied";

  // Confirmation is gated purely by the missing payment — say so instead of
  // rendering nothing and leaving the admin guessing.
  const awaitingPaymentBeforeConfirm =
    order.order_status === "pending" && !isPaid;

  // Shipped + unpaid is the one unrecoverable combination: the RPC refuses it
  // (deliberately — that's a dispute, not a data-entry slip), so point the admin
  // at the manual fix rather than silently offering no actions.
  const isStrandedUnpaid =
    !isPaid &&
    order.payment_status !== "failed" &&
    order.payment_status !== "refunded" &&
    order.order_status === "shipped";

  return (
    <AdminContainer width="narrow">
      <AdminPageHeader
        eyebrow="Pedidos"
        backHref="/admin/orders"
        backLabel="Volver a órdenes"
        title={
          <span className="flex flex-wrap items-center gap-3">
            <span>
              Pedido{" "}
              <span className="font-mono text-krov-rose">
                #{order.order_number}
              </span>
            </span>
            <StatusBadge status={order.order_status} />
            <PaymentBadge status={order.payment_status} />
          </span>
        }
        actions={
          <span className="text-xs text-krov-ash">
            {formatDate(order.created_at)}
          </span>
        }
      />

      <div className="grid grid-cols-1 lg:grid-cols-[1fr_320px] gap-5">
          {/* ──────── Left column: details ──────── */}
          <div className="space-y-5">
            <Panel title="Productos" index={nextIndex()} visible={pageMounted}>
              <ul className="divide-y divide-krov-smoke/70">
                {(order.order_items ?? []).map((item) => (
                  <li
                    key={item.id}
                    className="py-3 flex items-start justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <p className="text-sm text-krov-bone truncate">
                        {item.brand_name} — {item.product_name}
                      </p>
                      <p className="text-xs text-krov-ash">
                        {item.size_ml} ml{item.product_type === "decant_combo" ? " de cada perfume" : ""} · cant. {item.quantity} ·{" "}
                        <span className="font-mono">{item.sku}</span> ·{" "}
                        {formatPrice(item.unit_price)} c/u
                      </p>
                      {supplierByItem.get(item.id) && (
                        <p className="mt-1 text-xs text-krov-blush">
                          {supplierByItem.get(item.id)!.quantity} de {item.quantity}{" "}
                          {SUPPLIER_STATUS_TEXT[supplierByItem.get(item.id)!.status] ?? supplierByItem.get(item.id)!.status} ·{" "}
                          <a href="/admin/proveedores?tab=reservas" className="underline underline-offset-2">
                            ver reservas
                          </a>
                        </p>
                      )}
                      {item.product_type === "decant_combo" && (
                        <ComboPourList
                          pours={comboPoursFor(order.order_combo_deductions, item.variant_id)}
                          quantity={item.quantity}
                        />
                      )}
                    </div>
                    <span className="text-sm text-krov-bone shrink-0 tabular-nums">
                      {formatPrice(item.line_total)}
                    </span>
                  </li>
                ))}
              </ul>
            </Panel>

            <Panel title="Cliente" index={nextIndex()} visible={pageMounted}>
              <dl className="text-sm text-krov-bone space-y-1.5">
                <Row label="Nombre" value={order.customer_name} />
                <Row label="Teléfono" value={order.customer_phone} />
                <Row label="Correo" value={order.customer_email ?? "—"} />
              </dl>
            </Panel>

            <Panel title="Entrega" index={nextIndex()} visible={pageMounted}>
              <dl className="text-sm text-krov-bone space-y-1.5">
                <Row
                  label="Provincia / Cantón"
                  value={`${order.shipping_province} / ${order.shipping_canton}`}
                />
                {order.shipping_district && (
                  <Row label="Distrito" value={order.shipping_district} />
                )}
                <Row label="Señas" value={order.shipping_address} />
                {order.shipping_reference && (
                  <Row label="Referencia" value={order.shipping_reference} />
                )}
                {order.shipping_method && (
                  <Row label="Método" value={order.shipping_method} />
                )}
              </dl>
            </Panel>

            <Panel title="Pago" index={nextIndex()} visible={pageMounted}>
              <dl className="text-sm text-krov-bone space-y-1.5">
                <Row label="Estado" value={paymentStatusLabel(order.payment_status)} />
                <Row label="Proveedor" value={order.payment_provider ?? "—"} />
                <Row
                  label="Referencia"
                  value={
                    order.payment_reference ? (
                      <span className="font-mono text-xs">
                        {order.payment_reference}
                      </span>
                    ) : (
                      "—"
                    )
                  }
                />
                <Row
                  label="Pagado"
                  value={order.paid_at ? formatDate(order.paid_at) : "—"}
                />
              </dl>
            </Panel>

            {order.notes && (
              <Panel title="Notas" index={nextIndex()} visible={pageMounted}>
                <p className="text-sm text-krov-bone whitespace-pre-wrap">
                  {order.notes}
                </p>
              </Panel>
            )}
          </div>

          {/* ──────── Right column: totals + actions ──────── */}
          <aside className="space-y-4 lg:sticky lg:top-24 lg:self-start">
            <Panel title="Total" index={nextIndex()} visible={pageMounted}>
              <dl className="text-sm space-y-2">
                <div className="flex justify-between text-krov-ash">
                  <dt>Subtotal</dt>
                  <dd className="tabular-nums text-krov-bone">
                    {formatPrice(order.subtotal)}
                  </dd>
                </div>
                <div className="flex justify-between text-krov-ash">
                  <dt>Envío</dt>
                  <dd className="tabular-nums text-krov-bone">
                    {order.shipping_cost > 0
                      ? formatPrice(order.shipping_cost)
                      : "Gratis"}
                  </dd>
                </div>
                {order.discount > 0 && (
                  <div className="flex justify-between text-krov-ash">
                    <dt>Descuento</dt>
                    <dd className="tabular-nums text-emerald-300">
                      −{formatPrice(order.discount)}
                    </dd>
                  </div>
                )}
                <div className="flex justify-between text-base font-semibold pt-3 border-t border-krov-smoke">
                  <dt className="text-krov-bone">Total</dt>
                  <dd className="tabular-nums text-krov-rose">
                    {formatPrice(order.total)}
                  </dd>
                </div>
              </dl>
            </Panel>

            <Panel title="Acciones" index={nextIndex()} visible={pageMounted}>
              <div className="space-y-2">
                {canMarkPaid && (
                  <ActionButton
                    label="Marcar pagado"
                    onClick={runMarkPaid}
                    disabled={isPending}
                    variant="primary"
                  />
                )}
                {canConfirm && (
                  <ActionButton
                    label="Confirmar (Recibido)"
                    onClick={() => runAdvance("received")}
                    disabled={isPending}
                    variant="primary"
                  />
                )}
                {canShip && (
                  <ActionButton
                    label="Marcar enviado"
                    onClick={() => runAdvance("shipped")}
                    disabled={isPending}
                    variant="primary"
                  />
                )}
                {awaitingPaymentBeforeConfirm && (
                  <p className="text-xs text-krov-ash leading-relaxed border-l-2 border-krov-blood/40 pl-3 py-1">
                    Registra el pago antes de confirmar el pedido. Una vez
                    confirmado, el cobro ya no puede marcarse como pagado.
                  </p>
                )}
                {canDeny && (
                  <ActionButton
                    label="Cancelar pedido"
                    onClick={runDeny}
                    disabled={isPending}
                    variant="danger"
                  />
                )}
                {isStrandedUnpaid && (
                  <p className="text-xs text-amber-200/90 leading-relaxed border-l-2 border-amber-400/60 pl-3 py-1">
                    Este pedido se envió sin registrar el pago. Por seguridad no
                    puede marcarse como pagado desde aquí — verifica si realmente
                    se cobró y corrige{" "}
                    <span className="font-mono">payment_status</span> en la base
                    de datos.
                  </p>
                )}
                {!canMarkPaid && !canConfirm && !canShip && !canDeny && (
                  <p className="text-xs text-krov-ash py-2">
                    No hay acciones disponibles para este estado.
                  </p>
                )}
              </div>
            </Panel>

            <Panel title="Origen" index={nextIndex()} visible={pageMounted}>
              <p className="text-xs text-krov-ash">
                <span className="text-krov-bone">{order.source}</span>
                <br />
                Creado: {formatDate(order.created_at)}
                <br />
                Actualizado: {formatDate(order.updated_at)}
              </p>
            </Panel>
          </aside>
      </div>
    </AdminContainer>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function Panel({
  title,
  children,
  index,
  visible,
}: {
  title: string;
  children: React.ReactNode;
  index?: number;
  visible?: boolean;
}) {
  const delay = `${(index ?? 0) * 80}ms`;
  const style = {
    opacity: visible ? 1 : 0,
    transform: visible ? "translateY(0)" : "translateY(-8px)",
    transition: `opacity 300ms ease ${delay}, transform 300ms ease ${delay}`,
    willChange: "opacity, transform",
  };

  return (
    <section style={style} className="rounded-none border border-krov-smoke bg-krov-graphite p-4 sm:p-5">
      <h2 className="text-xs uppercase tracking-wider text-krov-ash mb-3">
        {title}
      </h2>
      {children}
    </section>
  );
}

function Row({
  label,
  value,
}: {
  label: string;
  value: React.ReactNode;
}) {
  return (
    <div className="flex flex-col sm:flex-row sm:gap-3">
      <dt className="text-krov-ash sm:w-32 shrink-0">{label}</dt>
      <dd className="text-krov-bone break-words">{value}</dd>
    </div>
  );
}

function ActionButton({
  label,
  onClick,
  disabled,
  variant,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  variant: "primary" | "danger";
}) {
  const variantCls =
    variant === "primary"
      ? "bg-krov-blood text-black hover:bg-krov-crimson"
      : "bg-red-600/90 text-white hover:bg-red-600 border border-red-600";
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`w-full rounded-none px-4 py-2.5 text-sm font-medium transition disabled:opacity-50 disabled:cursor-not-allowed ${variantCls}`}
    >
      {disabled ? "Procesando…" : label}
    </button>
  );
}

function StatusBadge({ status }: { status: string }) {
  const map: Record<string, [string, string]> = {
    pending: ["Pendiente", "bg-amber-500/20 text-amber-200"],
    received: ["Recibido", "bg-blue-500/20 text-blue-200"],
    shipped: ["Enviado", "bg-emerald-500/20 text-emerald-200"],
    denied: ["Cancelado", "bg-red-500/20 text-red-200"],
  };
  const [label, cls] = map[status] ?? [status, "bg-krov-smoke text-krov-ash"];
  return (
    <span
      className={`inline-block px-2 py-0.5 rounded-none text-[11px] font-semibold ${cls}`}
    >
      {label}
    </span>
  );
}

function PaymentBadge({ status }: { status: string }) {
  const map: Record<string, [string, string]> = {
    pending: ["Pago pendiente", "bg-amber-500/20 text-amber-200"],
    paid: ["Pagado", "bg-emerald-500/20 text-emerald-200"],
    failed: ["Pago fallido", "bg-red-500/20 text-red-200"],
    refunded: ["Reembolsado", "bg-purple-500/20 text-purple-200"],
  };
  const [label, cls] = map[status] ?? [status, "bg-krov-smoke text-krov-ash"];
  return (
    <span
      className={`inline-block px-2 py-0.5 rounded-none text-[11px] font-semibold ${cls}`}
    >
      {label}
    </span>
  );
}

function paymentStatusLabel(status: string): string {
  return (
    {
      pending: "Pendiente",
      paid: "Pagado",
      failed: "Fallido",
      refunded: "Reembolsado",
    }[status] ?? status
  );
}

function formatDate(iso: string): string {
  return new Date(iso).toLocaleString("es-CR", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}
