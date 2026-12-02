"use client";

import { useMemo, useState, useTransition } from "react";
import {
  confirmSupplierMappingAction,
  removeSupplierMappingAction,
  updateSupplierMappingAction,
} from "@/app/admin/proveedores/actions";
import { formatPrice } from "@/lib/format";
import { normalizeText } from "@/lib/suppliers/matching";
import { confirmAction, showConnectionError, showResult } from "./feedback";

/** A KROV bottle as the picker needs it (serializable). */
export interface PickerBottle {
  variant_id: string;
  sku: string;
  product_name: string;
  brand_name: string | null;
  size_ml: number;
  is_active: boolean;
}

export interface CatalogTableRow {
  id: string;
  external_id: string;
  name: string;
  brand: string | null;
  presentation: string | null;
  size_ml: number | null;
  cost_price: number | null;
  reported_qty: number;
  is_listed: boolean;
  missing_runs: number;
  lastSeen: string;
  link: { id: string; selling_enabled: boolean; max_units: number | null } | null;
  mapped: PickerBottle | null;
  marginPct: number | null;
  suggestions: Array<{ variant_id: string; score: number; ambiguous: boolean; bottle: PickerBottle }>;
}

const BTN =
  "border border-krov-smoke px-2 py-1 text-[11px] uppercase tracking-wide text-krov-bone transition-colors hover:bg-krov-graphite disabled:cursor-not-allowed disabled:opacity-50";

function bottleLabel(b: PickerBottle): string {
  return `${b.brand_name ? `${b.brand_name} · ` : ""}${b.product_name} · ${b.size_ml} ml · ${b.sku}${b.is_active ? "" : " (inactiva)"}`;
}

/**
 * The supplier catalog with its mappings. Suggestions are shown, never applied:
 * an admin confirms a specific KROV bottle, and the database re-checks sizes and
 * uniqueness. Supplier costs are visible here (admin only) and nowhere else.
 */
export default function SupplierCatalogTable({
  rows,
  bottles,
  minMarginPct,
}: {
  rows: CatalogTableRow[];
  bottles: PickerBottle[];
  minMarginPct: number | null;
}) {
  const [pending, start] = useTransition();
  const [openFor, setOpenFor] = useState<string | null>(null);

  const act = (fn: () => Promise<Parameters<typeof showResult>[0]>) =>
    start(async () => {
      try {
        const result = await fn();
        showResult(result);
        if (result.ok) setOpenFor(null);
      } catch {
        showConnectionError();
      }
    });

  if (rows.length === 0) {
    return <p className="border border-krov-smoke px-4 py-10 text-center text-sm text-krov-ash">Sin productos en esta vista.</p>;
  }

  return (
    <div className="overflow-x-auto border border-krov-smoke">
      <table className="w-full min-w-[56rem] text-left text-sm">
        <thead className="bg-krov-coal text-[10px] uppercase tracking-[0.18em] text-krov-ash">
          <tr>
            <th className="px-3 py-2.5">Proveedor</th>
            <th className="px-3 py-2.5">ID</th>
            <th className="px-3 py-2.5">Cantidad</th>
            <th className="px-3 py-2.5">Costo</th>
            <th className="px-3 py-2.5">Producto KROV</th>
            <th className="px-3 py-2.5">Acciones</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-krov-smoke">
          {rows.map((row) => {
            const marginLow = minMarginPct !== null && row.mapped && (row.marginPct === null || row.marginPct < minMarginPct);
            return (
              <tr key={row.id} className="align-top">
                <td className="px-3 py-3">
                  <p className="text-krov-bone">{row.name}</p>
                  <p className="text-xs text-krov-ash">
                    {row.brand ?? "Sin marca"} · {row.presentation ?? "—"}
                    {row.size_ml === null && <span className="ml-1 text-amber-300">(tamaño desconocido)</span>}
                  </p>
                  {!row.is_listed && (
                    <p className="mt-1 text-xs text-red-300">
                      No aparece en el catálogo ({row.missing_runs} {row.missing_runs === 1 ? "sincronización" : "sincronizaciones"})
                    </p>
                  )}
                  <p className="mt-1 text-[11px] text-krov-dust">Visto: {row.lastSeen}</p>
                </td>
                <td className="px-3 py-3 font-mono text-xs text-krov-ash">{row.external_id}</td>
                <td className="px-3 py-3 tabular-nums text-krov-bone">{row.is_listed ? row.reported_qty : "—"}</td>
                <td className="px-3 py-3 tabular-nums text-krov-ash">
                  {row.cost_price === null ? "—" : formatPrice(row.cost_price)}
                  {row.marginPct !== null && (
                    <p className={`text-[11px] ${marginLow ? "text-red-300" : "text-krov-dust"}`}>margen {row.marginPct}%</p>
                  )}
                  {marginLow && row.marginPct === null && <p className="text-[11px] text-red-300">sin costo: no se vende</p>}
                </td>
                <td className="px-3 py-3">
                  {row.mapped ? (
                    <>
                      <p className="text-krov-bone">{bottleLabel(row.mapped)}</p>
                      <p className={`text-xs ${row.link?.selling_enabled ? "text-emerald-300" : "text-krov-ash"}`}>
                        {row.link?.selling_enabled ? "Venta habilitada" : "Venta deshabilitada"}
                        {row.link?.max_units !== null && row.link?.max_units !== undefined && ` · tope ${row.link.max_units}`}
                      </p>
                    </>
                  ) : row.suggestions.length > 0 ? (
                    <ul className="space-y-1">
                      {row.suggestions.map((s) => (
                        <li key={s.variant_id} className="text-xs text-krov-ash">
                          <span className="text-krov-bone">{bottleLabel(s.bottle)}</span> · {s.score}%
                          {s.ambiguous && <span className="ml-1 text-amber-300">(ambiguo)</span>}
                          <button
                            type="button"
                            className={`${BTN} ml-2`}
                            disabled={pending}
                            onClick={async () => {
                              const ok = await confirmAction(
                                "Confirmar enlace",
                                `«${row.name}» (${row.presentation ?? "?"}) del proveedor = ${bottleLabel(s.bottle)}. Las ventas usarán este enlace.`,
                                "Confirmar"
                              );
                              if (ok) act(() => confirmSupplierMappingAction({ supplierProductId: row.id, variantId: s.variant_id }));
                            }}
                          >
                            Confirmar
                          </button>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <span className="text-xs italic text-krov-ash">Sin enlace</span>
                  )}
                </td>
                <td className="px-3 py-3">
                  <div className="flex flex-wrap gap-1.5">
                    {row.link ? (
                      <>
                        <button
                          type="button"
                          className={BTN}
                          disabled={pending}
                          onClick={() =>
                            act(() =>
                              updateSupplierMappingAction({
                                linkId: row.link!.id,
                                sellingEnabled: !row.link!.selling_enabled,
                                maxUnits: row.link!.max_units,
                              })
                            )
                          }
                        >
                          {row.link.selling_enabled ? "Deshabilitar venta" : "Habilitar venta"}
                        </button>
                        <CapEditor
                          disabled={pending}
                          value={row.link.max_units}
                          onSave={(v) =>
                            act(() =>
                              updateSupplierMappingAction({ linkId: row.link!.id, sellingEnabled: row.link!.selling_enabled, maxUnits: v })
                            )
                          }
                        />
                        <button
                          type="button"
                          className={BTN}
                          disabled={pending}
                          onClick={async () => {
                            const ok = await confirmAction(
                              "Quitar enlace",
                              "Se detiene de inmediato la venta con stock del proveedor para esta variante. Las reservas existentes se conservan.",
                              "Quitar"
                            );
                            if (ok) act(() => removeSupplierMappingAction(row.link!.id));
                          }}
                        >
                          Quitar
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className={BTN}
                        disabled={pending}
                        onClick={() => setOpenFor(openFor === row.id ? null : row.id)}
                      >
                        {openFor === row.id ? "Cerrar" : "Ligar manualmente"}
                      </button>
                    )}
                  </div>
                  {openFor === row.id && !row.link && (
                    <ManualLink
                      row={row}
                      bottles={bottles}
                      disabled={pending}
                      onConfirm={(variantId, allowUnknownSize) =>
                        act(() => confirmSupplierMappingAction({ supplierProductId: row.id, variantId, allowUnknownSize }))
                      }
                    />
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function CapEditor({ value, disabled, onSave }: { value: number | null; disabled: boolean; onSave: (v: number | null) => void }) {
  const [text, setText] = useState(value === null ? "" : String(value));
  return (
    <span className="inline-flex items-center gap-1">
      <input
        aria-label="Tope por producto"
        type="number"
        min={0}
        max={50}
        placeholder="tope"
        className="w-16 border border-krov-smoke bg-krov-void px-1.5 py-1 text-xs text-krov-bone"
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      <button
        type="button"
        className={BTN}
        disabled={disabled}
        onClick={() => onSave(text.trim() === "" ? null : Math.trunc(Number(text)))}
      >
        Guardar tope
      </button>
    </span>
  );
}

function ManualLink({
  row,
  bottles,
  disabled,
  onConfirm,
}: {
  row: CatalogTableRow;
  bottles: PickerBottle[];
  disabled: boolean;
  onConfirm: (variantId: string, allowUnknownSize: boolean) => void;
}) {
  const [query, setQuery] = useState(row.brand ?? "");
  const [selected, setSelected] = useState("");
  const [allowUnknown, setAllowUnknown] = useState(false);

  const options = useMemo(() => {
    const q = normalizeText(query);
    return bottles
      .filter((b) => row.size_ml === null || Number(b.size_ml) === Number(row.size_ml))
      .filter((b) => !q || normalizeText(`${b.brand_name ?? ""} ${b.product_name} ${b.sku}`).includes(q))
      .slice(0, 60);
  }, [bottles, query, row.size_ml]);

  return (
    <div className="mt-3 space-y-2 border border-krov-smoke bg-krov-coal p-3">
      <input
        className="w-full border border-krov-smoke bg-krov-void px-2 py-1.5 text-xs text-krov-bone"
        placeholder="Buscar por marca, nombre o SKU"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      <select
        className="w-full border border-krov-smoke bg-krov-void px-2 py-1.5 text-xs text-krov-bone"
        value={selected}
        onChange={(e) => setSelected(e.target.value)}
      >
        <option value="">Elegí la variante KROV…</option>
        {options.map((b) => (
          <option key={b.variant_id} value={b.variant_id}>
            {bottleLabel(b)}
          </option>
        ))}
      </select>
      {row.size_ml === null && (
        <label className="flex items-start gap-2 text-[11px] text-amber-300">
          <input type="checkbox" checked={allowUnknown} onChange={(e) => setAllowUnknown(e.target.checked)} />
          El proveedor no indica el tamaño en ml. Confirmo que es la misma presentación.
        </label>
      )}
      <button
        type="button"
        className={BTN}
        disabled={disabled || !selected || (row.size_ml === null && !allowUnknown)}
        onClick={() => onConfirm(selected, allowUnknown)}
      >
        Confirmar enlace
      </button>
    </div>
  );
}
