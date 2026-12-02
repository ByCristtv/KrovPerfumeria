import type { SupplierRunRow } from "@/features/admin/suppliers";
import { formatCR, reasonLabel, RUN_STATUS_LABEL, RUN_TRIGGER_LABEL } from "@/lib/suppliers/labels";

const STATUS_TONE: Record<string, string> = {
  succeeded: "text-emerald-300",
  dry_run: "text-krov-blush",
  running: "text-krov-bone",
  quarantined: "text-amber-300",
  failed: "text-red-300",
  blocked: "text-red-300",
};

function n(value: number | null): string {
  return value === null ? "—" : String(value);
}

/**
 * Synchronization history. Errors are shown as recorded: the sync stores only
 * sanitized messages (no credentials, cookies or page content).
 */
export default function SupplierRunsTable({ rows }: { rows: SupplierRunRow[] }) {
  if (rows.length === 0) {
    return <p className="border border-krov-smoke px-4 py-10 text-center text-sm text-krov-ash">Sin sincronizaciones todavía.</p>;
  }
  return (
    <div className="overflow-x-auto border border-krov-smoke">
      <table className="w-full min-w-[56rem] text-left text-sm">
        <thead className="bg-krov-coal text-[10px] uppercase tracking-[0.18em] text-krov-ash">
          <tr>
            <th className="px-3 py-2.5">Inicio</th>
            <th className="px-3 py-2.5">Origen</th>
            <th className="px-3 py-2.5">Estado</th>
            <th className="px-3 py-2.5">Filas (válidas / inválidas)</th>
            <th className="px-3 py-2.5">Cambios</th>
            <th className="px-3 py-2.5">Duración</th>
            <th className="px-3 py-2.5">Detalle</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-krov-smoke">
          {rows.map((r) => {
            const summary = r.summary as { structure?: { quantity?: { zero?: number; max?: number | null } }; verdict?: string };
            return (
              <tr key={r.id} className="align-top">
                <td className="px-3 py-3 text-xs text-krov-bone">{formatCR(r.started_at)}</td>
                <td className="px-3 py-3 text-xs text-krov-ash">{RUN_TRIGGER_LABEL[r.trigger] ?? r.trigger}</td>
                <td className={`px-3 py-3 text-xs ${STATUS_TONE[r.status] ?? "text-krov-ash"}`}>
                  {RUN_STATUS_LABEL[r.status] ?? r.status}
                  {r.applied && <p className="text-[11px] text-krov-dust">aplicado</p>}
                </td>
                <td className="px-3 py-3 tabular-nums text-xs text-krov-ash">
                  {n(r.rows_found)} ({n(r.rows_valid)} / {n(r.rows_invalid)})
                  {(r.duplicate_ids ?? 0) > 0 && <p className="text-amber-300">{r.duplicate_ids} IDs duplicados</p>}
                </td>
                <td className="px-3 py-3 tabular-nums text-xs text-krov-ash">
                  {r.applied ? (
                    <>
                      +{n(r.products_added)} · Δ{n(r.products_changed)} · −{n(r.products_missing)}
                      <p className="text-[11px] text-krov-dust">ligados afectados: {n(r.mapped_affected)}</p>
                    </>
                  ) : (
                    "—"
                  )}
                </td>
                <td className="px-3 py-3 tabular-nums text-xs text-krov-ash">
                  {r.duration_ms === null ? "—" : `${(r.duration_ms / 1000).toFixed(1)} s`}
                </td>
                <td className="px-3 py-3 text-xs text-krov-ash">
                  {r.error_code && <p className="text-krov-bone">{reasonLabel(r.error_code)}</p>}
                  {r.http_status !== null && <p>HTTP {r.http_status}</p>}
                  {r.error_message && <p className="max-w-xs break-words">{r.error_message}</p>}
                  {r.quarantine_reasons?.length > 0 && <p className="text-amber-300">{r.quarantine_reasons.map(reasonLabel).join(", ")}</p>}
                  {r.warnings?.length > 0 && <p className="text-krov-dust">Avisos: {r.warnings.join(", ")}</p>}
                  {r.status === "dry_run" && summary?.structure?.quantity && (
                    <p className="text-krov-dust">
                      veredicto: {summary.verdict ?? "—"} · en 0: {summary.structure.quantity.zero ?? "—"} · máx: {summary.structure.quantity.max ?? "—"}
                    </p>
                  )}
                  {r.status === "dry_run" && (
                    // Structure report only: attribute coverage, quantity
                    // distribution, page signals. No names, ids or prices.
                    <details className="mt-1">
                      <summary className="cursor-pointer text-krov-blush">Informe de estructura</summary>
                      <pre className="mt-1 max-h-72 max-w-md overflow-auto whitespace-pre-wrap bg-krov-void p-2 text-[10px] leading-snug text-krov-ash">
                        {JSON.stringify(r.summary, null, 2)}
                      </pre>
                    </details>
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
