"use client";

import { useTransition } from "react";
import {
  clearSupplierSessionAction,
  resumeSupplierSyncAction,
  runSupplierSyncAction,
} from "@/app/admin/proveedores/actions";
import { confirmAction, showConnectionError, showResult } from "./feedback";

const BTN =
  "border border-krov-smoke px-3 py-2 text-[11px] uppercase tracking-[0.16em] text-krov-bone transition-colors hover:bg-krov-graphite disabled:cursor-not-allowed disabled:opacity-50";
const BTN_PRIMARY =
  "border border-krov-blood bg-krov-blood/15 px-3 py-2 text-[11px] uppercase tracking-[0.16em] text-krov-blush transition-colors hover:bg-krov-blood/30 disabled:cursor-not-allowed disabled:opacity-50";

/**
 * Manual sync controls. Every button runs a server action that re-checks the
 * admin role; the database admits one run at a time and one manual run every
 * two minutes, whatever is clicked here.
 */
export default function SupplierSyncControls({
  supplierId,
  paused,
  hasSession,
  syncEnabled,
}: {
  supplierId: string;
  paused: string | null;
  hasSession: boolean;
  syncEnabled: boolean;
}) {
  const [pending, start] = useTransition();

  const run = (fn: () => Promise<Parameters<typeof showResult>[0]>) =>
    start(async () => {
      try {
        showResult(await fn());
      } catch {
        showConnectionError();
      }
    });

  return (
    <div className="flex flex-wrap gap-2">
      <button
        type="button"
        className={BTN_PRIMARY}
        disabled={pending || !!paused || !syncEnabled}
        title={!syncEnabled ? "Activa la integración y la sincronización en Ajustes" : undefined}
        onClick={() => run(() => runSupplierSyncAction("manual"))}
      >
        {pending ? "Procesando…" : "Sincronizar ahora"}
      </button>
      <button
        type="button"
        className={BTN}
        disabled={pending || !!paused}
        onClick={async () => {
          const ok = await confirmAction(
            "Prueba sin aplicar",
            "Se iniciará sesión en el portal del proveedor con la cuenta mayorista, se leerá el catálogo y se registrará un informe de estructura (sin nombres ni precios). No se cambia ningún inventario.",
            "Ejecutar prueba"
          );
          if (ok) run(() => runSupplierSyncAction("dry_run"));
        }}
      >
        Prueba (dry run)
      </button>
      {paused && (
        <button
          type="button"
          className={BTN}
          disabled={pending}
          onClick={async () => {
            const ok = await confirmAction(
              "Reanudar la sincronización",
              paused === "blocked"
                ? "El portal bloqueó o desafió la conexión. Reanudar solo si ya verificaste manualmente que el acceso normal funciona."
                : "El acceso fue rechazado. Reanudar solo después de verificar la cuenta mayorista manualmente en el portal.",
              "Reanudar"
            );
            if (ok) run(() => resumeSupplierSyncAction(supplierId));
          }}
        >
          Reanudar
        </button>
      )}
      {hasSession && (
        <button
          type="button"
          className={BTN}
          disabled={pending}
          onClick={async () => {
            const ok = await confirmAction(
              "Olvidar la sesión del portal",
              "La próxima sincronización iniciará sesión de nuevo.",
              "Olvidar sesión"
            );
            if (ok) run(() => clearSupplierSessionAction(supplierId));
          }}
        >
          Olvidar sesión
        </button>
      )}
    </div>
  );
}
