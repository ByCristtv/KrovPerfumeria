/**
 * Admin-facing Spanish labels for the supplier panel, plus a deterministic
 * Costa Rica date formatter (UTC-6, no DST). Deterministic on purpose: Node and
 * the browser ship different ICU data, and Intl output differences have caused
 * hydration mismatches in this project before.
 */

const CR_OFFSET_MS = -6 * 60 * 60 * 1000;

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** "29/11/2026 14:05" in Costa Rica time, or "—". */
export function formatCR(iso: string | null | undefined): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  const d = new Date(ms + CR_OFFSET_MS);
  return `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

/** "hace 12 min", "hace 3 h", "hace 2 d", or "nunca". */
export function formatAgo(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "nunca";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "nunca";
  const min = Math.max(0, Math.round((now - ms) / 60_000));
  if (min < 1) return "hace instantes";
  if (min < 60) return `hace ${min} min`;
  const h = Math.round(min / 60);
  if (h < 48) return `hace ${h} h`;
  return `hace ${Math.round(h / 24)} d`;
}

export const RUN_STATUS_LABEL: Record<string, string> = {
  running: "En curso",
  succeeded: "Aplicado",
  failed: "Falló",
  quarantined: "Cuarentena",
  blocked: "Bloqueado",
  dry_run: "Prueba",
};

export const RUN_TRIGGER_LABEL: Record<string, string> = {
  cron: "Programado",
  manual: "Manual",
  dry_run: "Prueba",
  checkout: "Checkout",
};

export const REASON_LABEL: Record<string, string> = {
  duplicate_ids: "IDs duplicados",
  empty_catalog: "Catálogo vacío",
  invalid_rows: "Demasiadas filas inválidas",
  catalog_too_small: "Catálogo por debajo del mínimo",
  catalog_shrank: "El catálogo se redujo demasiado",
  catalog_grew: "El catálogo creció demasiado",
  zero_share_jump: "Salto en productos agotados",
  mapped_mass_zero: "Muchos productos ligados en 0",
  auth_failed: "Acceso rechazado",
  blocked: "Bloqueo / desafío del portal",
  network: "Error de red",
  unexpected: "Respuesta inesperada",
  not_configured: "Credenciales no configuradas",
  structure_changed: "Cambió la estructura del portal",
  unparsed_rows: "Filas ilegibles",
  truncated_response: "Respuesta incompleta",
  session_expired: "Sesión vencida",
  lease_expired: "La ejecución no terminó",
  internal_error: "Error interno",
  quarantined: "Cuarentena",
  parse_error: "Error de lectura",
};

export const ALERT_LABEL: Record<string, string> = {
  auth_failed: "Acceso al portal rechazado",
  blocked: "Portal bloqueó la sincronización",
  repeated_failures: "Fallos repetidos",
  quarantined: "Catálogo en cuarentena",
  parser_failure: "Cambió la estructura del portal",
  stale: "Inventario desactualizado",
  margin: "Margen insuficiente",
};

export const ALLOCATION_STATUS_LABEL: Record<string, string> = {
  reserved: "Reservado",
  confirmed: "Pagado · por pedir",
  fulfilled: "Pedido al proveedor",
  released: "Liberado",
  cancelled: "Cancelado tras pedir",
};

export function reasonLabel(code: string | null | undefined): string {
  if (!code) return "—";
  return REASON_LABEL[code] ?? code;
}

/** The overall health shown at the top of the panel. */
export type SupplierHealth = "off" | "paused" | "stale" | "failing" | "healthy" | "never";

export function supplierHealth(
  s: {
    is_enabled: boolean;
    sync_enabled: boolean;
    sync_paused_reason: string | null;
    last_success_fetched_at: string | null;
    max_snapshot_age_minutes: number;
    consecutive_failures: number;
  },
  now = Date.now()
): SupplierHealth {
  if (!s.is_enabled || !s.sync_enabled) return "off";
  if (s.sync_paused_reason) return "paused";
  if (!s.last_success_fetched_at) return "never";
  const age = now - Date.parse(s.last_success_fetched_at);
  if (!Number.isFinite(age) || age > s.max_snapshot_age_minutes * 60_000) return "stale";
  if (s.consecutive_failures > 0) return "failing";
  return "healthy";
}

export const HEALTH_LABEL: Record<SupplierHealth, { text: string; className: string }> = {
  off: { text: "Desactivada", className: "text-krov-ash" },
  paused: { text: "En pausa", className: "text-amber-300" },
  stale: { text: "Desactualizada", className: "text-red-300" },
  failing: { text: "Con fallos recientes", className: "text-amber-300" },
  healthy: { text: "Al día", className: "text-emerald-300" },
  never: { text: "Sin sincronizar", className: "text-krov-ash" },
};
