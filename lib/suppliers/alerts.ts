import type { EmailService } from "@/lib/email/types";
import { esc, panel, wrapEmail } from "@/lib/notifications/templates/layout";

/**
 * Admin alerts for the supplier sync.
 *
 * Deduplication and throttling live in the database (claim_supplier_alert): an
 * alert email goes out when the alert is raised and was not notified within the
 * throttle window, so a flapping or persistent problem sends at most one email
 * per window. One recovery email is sent when a successful run closes alerts.
 *
 * The emails carry only operational facts (status, reason code, counts, time).
 * Never credentials, cookies, supplier prices or raw page content.
 */

export type SupplierAlertType =
  | "auth_failed"
  | "blocked"
  | "repeated_failures"
  | "quarantined"
  | "parser_failure"
  | "stale"
  | "margin";

/** Minutes between two emails for the same active alert. */
export const ALERT_THROTTLE_MINUTES = 360;

const TITLES: Record<SupplierAlertType, string> = {
  auth_failed: "El acceso al portal del proveedor falló",
  blocked: "El portal del proveedor bloqueó la sincronización",
  repeated_failures: "La sincronización con el proveedor falla repetidamente",
  quarantined: "Un catálogo del proveedor quedó en cuarentena",
  parser_failure: "La estructura del portal del proveedor cambió",
  stale: "El inventario del proveedor está desactualizado",
  margin: "Hay productos del proveedor por debajo del margen mínimo",
};

const ACTIONS: Record<SupplierAlertType, string> = {
  auth_failed:
    "La sincronización quedó en pausa. Verificá la cuenta mayorista manualmente y reanudá la sincronización desde el panel. No se reintenta sola.",
  blocked:
    "La sincronización quedó en pausa y no se reintenta. Revisá el portal manualmente antes de reanudarla desde el panel.",
  repeated_failures: "Revisá el historial de sincronizaciones en el panel.",
  quarantined: "El catálogo no se aplicó. Revisá el motivo en el historial; el inventario anterior se conserva.",
  parser_failure:
    "El catálogo no se pudo leer. Las ventas desde proveedor se detienen solas cuando el inventario queda desactualizado.",
  stale:
    "Las ventas con stock del proveedor están detenidas hasta la próxima sincronización correcta. El stock propio no se ve afectado.",
  margin: "Revisá los precios en el panel de proveedores.",
};

export interface SupplierAlertNotifier {
  raise(type: SupplierAlertType, detail: string): Promise<void>;
  recovered(types: string[]): Promise<void>;
}

export function buildAlertEmail(opts: {
  supplierName: string;
  type: SupplierAlertType;
  detail: string;
  adminUrl: string;
  at: Date;
}) {
  const heading = TITLES[opts.type];
  const body =
    panel(
      "Detalle",
      `<p style="margin:0 0 8px 0;">Proveedor: <strong>${esc(opts.supplierName)}</strong></p>` +
        `<p style="margin:0 0 8px 0;">Motivo: <code>${esc(opts.type)}</code> — ${esc(opts.detail)}</p>` +
        `<p style="margin:0;">Fecha: ${esc(opts.at.toISOString())}</p>`
    ) +
    `<p style="margin:0 0 12px 0;">${esc(ACTIONS[opts.type])}</p>` +
    `<p style="margin:0;"><a href="${esc(opts.adminUrl)}" style="color:#ff0b55;">Abrir el panel de proveedores</a></p>`;
  return {
    subject: `[KROV] ${heading}`,
    html: wrapEmail({ title: heading, accent: "#ff0b55", heading, body }),
    text: `${heading}\nProveedor: ${opts.supplierName}\nMotivo: ${opts.type} - ${opts.detail}\n${ACTIONS[opts.type]}\n${opts.adminUrl}`,
  };
}

export function buildRecoveryEmail(opts: { supplierName: string; types: string[]; adminUrl: string }) {
  const heading = "La sincronización con el proveedor se recuperó";
  const list = opts.types.map((t) => `<code>${esc(t)}</code>`).join(", ");
  const body =
    `<p style="margin:0 0 12px 0;">${esc(opts.supplierName)}: la última sincronización se aplicó correctamente.</p>` +
    `<p style="margin:0 0 12px 0;">Alertas cerradas: ${list}</p>` +
    `<p style="margin:0;"><a href="${esc(opts.adminUrl)}" style="color:#ff0b55;">Abrir el panel de proveedores</a></p>`;
  return {
    subject: `[KROV] ${heading}`,
    html: wrapEmail({ title: heading, accent: "#2e7d32", heading, body }),
    text: `${heading}\n${opts.supplierName}\nAlertas cerradas: ${opts.types.join(", ")}\n${opts.adminUrl}`,
  };
}

/**
 * An email notifier bound to one supplier. `claim` is the database dedupe:
 * only when it returns true is an email sent. Email failures are logged and
 * swallowed - an alert must never fail the sync run that raised it.
 */
export function createEmailAlertNotifier(deps: {
  email: EmailService | null;
  to: string | null;
  supplierName: string;
  adminUrl: string;
  claim: (type: SupplierAlertType, detail: string) => Promise<boolean>;
  now?: () => Date;
}): SupplierAlertNotifier {
  const now = deps.now ?? (() => new Date());

  async function send(message: { subject: string; html: string; text: string }) {
    if (!deps.email || !deps.to) return;
    const result = await deps.email.send({ to: deps.to, ...message });
    if (!result.ok) console.error("[suppliers] alert email failed", { error: result.error });
  }

  return {
    async raise(type, detail) {
      try {
        if (!(await deps.claim(type, detail))) return;
        await send(buildAlertEmail({ supplierName: deps.supplierName, type, detail, adminUrl: deps.adminUrl, at: now() }));
      } catch (err) {
        console.error("[suppliers] alert failed", { type, error: err instanceof Error ? err.message : String(err) });
      }
    },
    async recovered(types) {
      if (types.length === 0) return;
      try {
        await send(buildRecoveryEmail({ supplierName: deps.supplierName, types, adminUrl: deps.adminUrl }));
      } catch (err) {
        console.error("[suppliers] recovery email failed", { error: err instanceof Error ? err.message : String(err) });
      }
    },
  };
}
