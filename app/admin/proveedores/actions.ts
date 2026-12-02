"use server";

import { revalidatePath } from "next/cache";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import { runEclipseSync } from "@/lib/suppliers/server";
import type { ActionResult } from "@/types/action";

/**
 * Admin -> Proveedores server actions.
 *
 * Same layering as every admin action:
 *   1. proxy.ts keeps non-admins off /admin/*.
 *   2. Each action re-checks the caller's role (a server action can be POSTed
 *      directly) and validates its input.
 *   3. The database writes go through SECURITY DEFINER RPCs that check
 *      is_admin() themselves (20261130000400). The supplier tables have no
 *      write policy at all.
 *
 * Running a sync is the exception to (3): it needs the service role, so it
 * goes through lib/suppliers/server.ts AFTER the role check here. The database
 * still rate-limits manual runs (one per 2 minutes) and admits one run at a
 * time; the supplier credentials never leave the server.
 */

type Server = Awaited<ReturnType<typeof createClient>>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = SupabaseClient<any, any, any>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PATH = "/admin/proveedores";

async function requireAdmin(): Promise<
  { ok: true; supabase: Untyped; userId: string } | { ok: false; result: ActionResult<never> }
> {
  const supabase: Server = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, result: { ok: false, message: "Tu sesión expiró. Vuelve a iniciar sesión." } };
  const { data: caller } = await supabase.from("profiles").select("role").eq("id", user.id).single();
  if (caller?.role !== "admin") {
    return { ok: false, result: { ok: false, message: "No tienes permiso para realizar esta acción." } };
  }
  return { ok: true, supabase: supabase as unknown as Untyped, userId: user.id };
}

/** Database messages are admin-facing English; map the expected ones to Spanish. */
function dbMessage(error: { message?: string; code?: string } | null | undefined): string {
  const msg = error?.message ?? "";
  if (error?.code === "42501" || /insufficient privilege/i.test(msg)) return "No tienes permiso para realizar esta acción.";
  if (error?.code === "23514") return "Uno de los valores está fuera del rango permitido.";
  if (/PGRST202|could not find the function|schema cache/i.test(msg)) {
    return "Falta aplicar las migraciones de proveedores (20261130000100–0400) en esta base de datos.";
  }
  if (/size mismatch/i.test(msg)) return "El tamaño del proveedor no coincide con el de la variante KROV.";
  if (/size is unknown/i.test(msg)) return "El tamaño del proveedor es desconocido: confirmalo explícitamente.";
  if (/only bottles/i.test(msg)) return "Solo frascos y sets pueden venderse con stock del proveedor (nunca decants ni combos).";
  if (/already mapped to another variant/i.test(msg)) return "Ese producto del proveedor ya está ligado a otra variante. Quitá ese enlace primero.";
  if (/already mapped to another supplier product/i.test(msg)) return "Esa variante KROV ya está ligada a otro producto del proveedor. Quitá ese enlace primero.";
  if (/unknown setting|must be/i.test(msg)) return "Configuración inválida.";
  if (/only reserved or confirmed/i.test(msg)) return "Solo una reserva activa puede marcarse como pedida al proveedor.";
  if (/order is denied/i.test(msg)) return "El pedido está cancelado; esa reserva no debe pedirse.";
  console.error("[admin/proveedores] unexpected database error", { message: msg, code: error?.code });
  return "No se pudo completar la acción. Intenta de nuevo.";
}

const SYNC_MESSAGES: Record<string, string> = {
  live_fetch_disabled: "La conexión con el proveedor está desactivada en este entorno (SUPPLIER_SYNC_LIVE_FETCH).",
  preview_deployment: "Los despliegues de vista previa nunca se conectan con el proveedor.",
  disabled: "La integración está desactivada.",
  sync_disabled: "La sincronización está desactivada.",
  paused: "La sincronización está en pausa. Reanúdala primero.",
  already_running: "Ya hay una sincronización en curso.",
  rate_limited: "Espera unos minutos entre sincronizaciones manuales.",
  unknown_supplier: "El proveedor no existe en esta base de datos.",
  begin_failed: "No se pudo iniciar la sincronización (¿migraciones aplicadas?).",
  not_due: "Aún no corresponde sincronizar.",
};

export async function runSupplierSyncAction(
  mode: "manual" | "dry_run"
): Promise<ActionResult<{ status: string; reason: string | null }>> {
  if (mode !== "manual" && mode !== "dry_run") return { ok: false, message: "Modo inválido." };
  const auth = await requireAdmin();
  if (!auth.ok) return auth.result;

  const outcome = await runEclipseSync(mode, auth.userId);
  revalidatePath(PATH);
  if (outcome.status === "skipped") {
    return { ok: false, message: SYNC_MESSAGES[outcome.reason] ?? `No se ejecutó (${outcome.reason}).` };
  }
  const reason = outcome.reason ?? null;
  const message =
    outcome.status === "succeeded"
      ? "Catálogo sincronizado y aplicado."
      : outcome.status === "dry_run"
        ? "Prueba completada: se registró el informe de estructura, no se aplicó nada."
        : outcome.status === "quarantined"
          ? "El catálogo quedó en cuarentena y no se aplicó. Revisa el historial."
          : outcome.status === "blocked"
            ? "El portal bloqueó o desafió la conexión. La sincronización quedó en pausa."
            : "La sincronización falló. Revisa el historial.";
  return { ok: outcome.status === "succeeded" || outcome.status === "dry_run", message, data: { status: outcome.status, reason } };
}

const SETTING_KEYS = new Set([
  "is_enabled", "sync_enabled", "shadow_mode", "purchasing_enabled",
  "sync_interval_minutes", "max_snapshot_age_minutes", "safety_buffer_units", "max_units_per_product",
  "min_catalog_rows", "max_reported_qty", "max_auth_failures", "checkout_refresh_minutes",
  "max_catalog_drop_pct", "max_catalog_growth_pct", "max_mapped_zeroed_pct",
  "max_zero_share_increase_pts", "max_invalid_row_pct", "min_margin_pct", "delivery_note",
]);

/** Settings supplier_variant_offer reads: a change alters the cached homepage. */
const OFFER_KEYS = [
  "is_enabled", "shadow_mode", "purchasing_enabled", "max_snapshot_age_minutes",
  "safety_buffer_units", "max_units_per_product", "min_margin_pct", "delivery_note",
];

export async function updateSupplierSettingsAction(
  supplierId: string,
  settings: Record<string, unknown>
): Promise<ActionResult> {
  if (!UUID_RE.test(supplierId)) return { ok: false, message: "Proveedor inválido." };
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    return { ok: false, message: "Configuración inválida." };
  }
  for (const key of Object.keys(settings)) {
    if (!SETTING_KEYS.has(key)) return { ok: false, message: "Configuración inválida." };
  }
  const auth = await requireAdmin();
  if (!auth.ok) return auth.result;

  const { error } = await auth.supabase.rpc("admin_update_supplier_settings", {
    p_supplier_id: supplierId,
    p_settings: settings,
  });
  if (error) return { ok: false, message: dbMessage(error) };
  revalidatePath(PATH);
  // These change what the storefront may offer (supplier_variant_offer).
  if (OFFER_KEYS.some((key) => key in settings)) {
    revalidatePath("/");
  }
  return { ok: true, message: "Configuración guardada." };
}

async function simpleRpc(fn: string, args: Record<string, unknown>, success: string): Promise<ActionResult> {
  const auth = await requireAdmin();
  if (!auth.ok) return auth.result;
  const { data, error } = await auth.supabase.rpc(fn, args);
  if (error) return { ok: false, message: dbMessage(error) };
  if (data === false) return { ok: false, message: "No se encontró el registro (¿ya cambió?)." };
  revalidatePath(PATH);
  return { ok: true, message: success };
}

export async function resumeSupplierSyncAction(supplierId: string): Promise<ActionResult> {
  if (!UUID_RE.test(supplierId)) return { ok: false, message: "Proveedor inválido." };
  return simpleRpc("admin_resume_supplier_sync", { p_supplier_id: supplierId }, "Sincronización reanudada.");
}

export async function clearSupplierSessionAction(supplierId: string): Promise<ActionResult> {
  if (!UUID_RE.test(supplierId)) return { ok: false, message: "Proveedor inválido." };
  return simpleRpc("admin_clear_supplier_session", { p_supplier_id: supplierId }, "Sesión del portal eliminada.");
}

export async function confirmSupplierMappingAction(input: {
  supplierProductId: string;
  variantId: string;
  maxUnits?: number | null;
  allowUnknownSize?: boolean;
}): Promise<ActionResult> {
  if (!UUID_RE.test(input?.supplierProductId ?? "") || !UUID_RE.test(input?.variantId ?? "")) {
    return { ok: false, message: "Selección inválida." };
  }
  const maxUnits = input.maxUnits ?? null;
  if (maxUnits !== null && (!Number.isInteger(maxUnits) || maxUnits < 0 || maxUnits > 50)) {
    return { ok: false, message: "El tope por producto debe ser un entero entre 0 y 50." };
  }
  const result = await simpleRpc(
    "admin_confirm_supplier_mapping",
    {
      p_supplier_product_id: input.supplierProductId,
      p_variant_id: input.variantId,
      p_max_units: maxUnits,
      p_allow_unknown_size: input.allowUnknownSize === true,
    },
    "Enlace confirmado."
  );
  if (result.ok) revalidatePath("/");
  return result;
}

export async function updateSupplierMappingAction(input: {
  linkId: string;
  sellingEnabled: boolean;
  maxUnits: number | null;
}): Promise<ActionResult> {
  if (!UUID_RE.test(input?.linkId ?? "")) return { ok: false, message: "Enlace inválido." };
  if (typeof input.sellingEnabled !== "boolean") return { ok: false, message: "Valor inválido." };
  const maxUnits = input.maxUnits;
  if (maxUnits !== null && (!Number.isInteger(maxUnits) || maxUnits < 0 || maxUnits > 50)) {
    return { ok: false, message: "El tope por producto debe ser un entero entre 0 y 50." };
  }
  const result = await simpleRpc(
    "admin_update_supplier_mapping",
    {
      p_link_id: input.linkId,
      p_selling_enabled: input.sellingEnabled,
      p_max_units: maxUnits,
      p_clear_max_units: maxUnits === null,
    },
    "Enlace actualizado."
  );
  if (result.ok) revalidatePath("/");
  return result;
}

export async function removeSupplierMappingAction(linkId: string): Promise<ActionResult> {
  if (!UUID_RE.test(linkId)) return { ok: false, message: "Enlace inválido." };
  const result = await simpleRpc("admin_remove_supplier_mapping", { p_link_id: linkId }, "Enlace eliminado.");
  if (result.ok) revalidatePath("/");
  return result;
}

export async function markSupplierAllocationFulfilledAction(allocationId: string): Promise<ActionResult> {
  if (!UUID_RE.test(allocationId)) return { ok: false, message: "Reserva inválida." };
  return simpleRpc(
    "admin_mark_supplier_allocation_fulfilled",
    { p_allocation_id: allocationId },
    "Marcado como pedido al proveedor."
  );
}
