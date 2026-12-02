"use client";

import { useState, useTransition } from "react";
import { updateSupplierSettingsAction } from "@/app/admin/proveedores/actions";
import type { SupplierRow } from "@/features/admin/suppliers";
import { confirmAction, showConnectionError, showResult } from "./feedback";

type Switch = "is_enabled" | "sync_enabled" | "shadow_mode" | "purchasing_enabled";
type NumberKey =
  | "sync_interval_minutes"
  | "max_snapshot_age_minutes"
  | "safety_buffer_units"
  | "max_units_per_product"
  | "min_catalog_rows"
  | "max_catalog_drop_pct"
  | "max_catalog_growth_pct"
  | "max_mapped_zeroed_pct"
  | "max_zero_share_increase_pts"
  | "max_reported_qty"
  | "max_invalid_row_pct"
  | "max_auth_failures"
  | "checkout_refresh_minutes";

const SWITCHES: Array<{ key: Switch; label: string; help: string }> = [
  { key: "is_enabled", label: "Integración activa", help: "Interruptor general del proveedor." },
  { key: "sync_enabled", label: "Sincronización activa", help: "Permite leer el catálogo según la cadencia." },
  {
    key: "shadow_mode",
    label: "Modo sombra",
    help: "Sincroniza y registra, pero NO vende nada con stock del proveedor.",
  },
  {
    key: "purchasing_enabled",
    label: "Venta con stock del proveedor",
    help: "Interruptor de emergencia: apagarlo detiene de inmediato toda nueva venta con stock del proveedor. El stock propio, los decants y «Por encargo» no se ven afectados.",
  },
];

const NUMBERS: Array<{ key: NumberKey; label: string; help: string; step?: number }> = [
  { key: "sync_interval_minutes", label: "Cadencia (min)", help: "15–1440. Recomendado: 30." },
  { key: "max_snapshot_age_minutes", label: "Antigüedad máxima (min)", help: "Pasado este tiempo sin una sincronización correcta, no se vende con stock del proveedor." },
  {
    key: "checkout_refresh_minutes",
    label: "Frescura al pagar (min)",
    help: "Si un carrito usa stock del proveedor y la última sincronización es más antigua, se sincroniza antes de crear el pedido. 0 = nunca. Recomendado: 10.",
  },
  { key: "safety_buffer_units", label: "Margen de seguridad (uds.)", help: "Se descuenta de la cantidad del proveedor. Con 1, un producto con 1 unidad en el proveedor se muestra Agotado. Recomendado: 0." },
  { key: "max_units_per_product", label: "Tope por producto (uds.)", help: "Máximo vendible a la vez por producto ligado. Recomendado: 2." },
  { key: "min_catalog_rows", label: "Filas mínimas del catálogo", help: "Por debajo, el catálogo queda en cuarentena." },
  { key: "max_catalog_drop_pct", label: "Caída máxima del catálogo (%)", help: "Respecto de la última sincronización aplicada.", step: 0.5 },
  { key: "max_catalog_growth_pct", label: "Crecimiento máximo (%)", help: "Respecto de la última sincronización aplicada.", step: 0.5 },
  { key: "max_mapped_zeroed_pct", label: "Ligados que pasan a 0 (%)", help: "Con 5 o más productos ligados con stock.", step: 0.5 },
  { key: "max_zero_share_increase_pts", label: "Aumento de agotados (pts)", help: "Puntos porcentuales.", step: 0.5 },
  { key: "max_invalid_row_pct", label: "Filas inválidas (%)", help: "Más que esto pone el catálogo en cuarentena.", step: 0.1 },
  { key: "max_reported_qty", label: "Cantidad máxima creíble", help: "Una fila con más se descarta." },
  { key: "max_auth_failures", label: "Fallos de acceso antes de pausar", help: "1–10. Recomendado: 2." },
];

const INPUT =
  "w-full border border-krov-smoke bg-krov-void px-2.5 py-1.5 text-sm text-krov-bone focus:border-krov-blood focus:outline-none";

export default function SupplierSettingsForm({ supplier }: { supplier: SupplierRow }) {
  const [pending, start] = useTransition();
  // A setting the database does not have yet (migration not applied) is not
  // shown, and therefore never sent.
  const fields = NUMBERS.filter((n) => typeof supplier[n.key] === "number");
  const [numbers, setNumbers] = useState<Record<NumberKey, string>>(
    () => Object.fromEntries(fields.map((n) => [n.key, String(supplier[n.key])])) as Record<NumberKey, string>
  );
  const [margin, setMargin] = useState(supplier.min_margin_pct === null ? "" : String(supplier.min_margin_pct));
  const [note, setNote] = useState(supplier.delivery_note ?? "");

  const save = (settings: Record<string, unknown>) =>
    start(async () => {
      try {
        showResult(await updateSupplierSettingsAction(supplier.id, settings));
      } catch {
        showConnectionError();
      }
    });

  const toggle = async (key: Switch) => {
    const next = !supplier[key];
    if (key === "purchasing_enabled" && next) {
      const ok = await confirmAction(
        "Activar la venta con stock del proveedor",
        "Los productos ligados podrán comprarse con el carrito cuando el inventario del proveedor esté al día. Verifica antes los enlaces, el modo sombra y el mensaje de entrega.",
        "Activar"
      );
      if (!ok) return;
    }
    if (key === "shadow_mode" && !next) {
      const ok = await confirmAction(
        "Salir del modo sombra",
        "Si la venta con stock del proveedor está activa, los productos ligados pasarán a poder comprarse.",
        "Salir del modo sombra"
      );
      if (!ok) return;
    }
    save({ [key]: next });
  };

  const submitNumbers = () => {
    const settings: Record<string, unknown> = {};
    for (const n of fields) {
      const value = Number(numbers[n.key]);
      if (!Number.isFinite(value)) {
        showResult({ ok: false, message: `Valor inválido en «${n.label}».` });
        return;
      }
      settings[n.key] = value;
    }
    const m = margin.trim();
    settings.min_margin_pct = m === "" ? null : Number(m);
    if (settings.min_margin_pct !== null && !Number.isFinite(settings.min_margin_pct)) {
      showResult({ ok: false, message: "Margen mínimo inválido." });
      return;
    }
    settings.delivery_note = note.trim() === "" ? null : note.trim();
    save(settings);
  };

  return (
    <div className="space-y-8">
      <section>
        <h2 className="mb-3 text-[10px] uppercase tracking-[0.28em] text-krov-rose">Interruptores</h2>
        <ul className="divide-y divide-krov-smoke border border-krov-smoke">
          {SWITCHES.map((s) => (
            <li key={s.key} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
              <div className="min-w-0 max-w-xl">
                <p className="text-sm text-krov-bone">{s.label}</p>
                <p className="mt-0.5 text-xs text-krov-ash">{s.help}</p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={supplier[s.key]}
                disabled={pending}
                onClick={() => void toggle(s.key)}
                className={`min-w-24 border px-3 py-1.5 text-[11px] uppercase tracking-[0.16em] transition-colors disabled:opacity-50 ${
                  supplier[s.key]
                    ? "border-emerald-500/60 bg-emerald-500/10 text-emerald-300"
                    : "border-krov-smoke text-krov-ash hover:bg-krov-graphite"
                }`}
              >
                {supplier[s.key] ? "Activo" : "Inactivo"}
              </button>
            </li>
          ))}
        </ul>
      </section>

      <section>
        <h2 className="mb-3 text-[10px] uppercase tracking-[0.28em] text-krov-rose">Parámetros</h2>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {fields.map((n) => (
            <label key={n.key} className="block">
              <span className="text-xs text-krov-bone">{n.label}</span>
              <input
                type="number"
                step={n.step ?? 1}
                className={`${INPUT} mt-1`}
                value={numbers[n.key]}
                onChange={(e) => setNumbers((prev) => ({ ...prev, [n.key]: e.target.value }))}
              />
              <span className="mt-1 block text-[11px] leading-snug text-krov-ash">{n.help}</span>
            </label>
          ))}
          <label className="block">
            <span className="text-xs text-krov-bone">Margen mínimo sobre costo (%)</span>
            <input
              type="number"
              step={0.5}
              className={`${INPUT} mt-1`}
              value={margin}
              placeholder="Sin regla"
              onChange={(e) => setMargin(e.target.value)}
            />
            <span className="mt-1 block text-[11px] leading-snug text-krov-ash">
              Vacío = sin regla. Con regla, un producto cuyo precio no supera costo × (1 + %) no se vende con stock del
              proveedor, y uno sin costo conocido tampoco.
            </span>
          </label>
        </div>
        <label className="mt-4 block">
          <span className="text-xs text-krov-bone">Mensaje de entrega para el cliente</span>
          <textarea
            className={`${INPUT} mt-1 min-h-20`}
            maxLength={240}
            value={note}
            placeholder="Ej.: Entrega estimada de 2 a 4 días hábiles."
            onChange={(e) => setNote(e.target.value)}
          />
          <span className="mt-1 block text-[11px] leading-snug text-krov-ash">
            Vacío = mensaje genérico sin plazo. No escribas un plazo que el proveedor no haya confirmado.
          </span>
        </label>
        <button
          type="button"
          disabled={pending}
          onClick={submitNumbers}
          className="mt-4 border border-krov-blood bg-krov-blood/15 px-4 py-2 text-[11px] uppercase tracking-[0.16em] text-krov-blush hover:bg-krov-blood/30 disabled:opacity-50"
        >
          {pending ? "Guardando…" : "Guardar parámetros"}
        </button>
      </section>
    </div>
  );
}
