
/**
 * Supplier integration environment. Server-side only: none of these are
 * NEXT_PUBLIC_, so they never reach a browser bundle.
 *
 *   ECLIPSE_PORTAL_EMAIL / ECLIPSE_PORTAL_PASSWORD
 *       KROV's own wholesale account. Never logged, never stored, never sent
 *       anywhere but the portal's login form. Set them ONLY on the environment
 *       that is meant to talk to Eclipse (see the runbook): never on Preview.
 *   SUPPLIER_SYNC_LIVE_FETCH = "true"
 *       Master switch for any network request to a supplier. Default OFF, so a
 *       deployment with credentials still cannot contact the portal until this
 *       is set on purpose. Tests never set it.
 *   SUPPLIER_SYNC_ALLOW_PREVIEW = "true"
 *       A Vercel Preview deployment refuses to contact the supplier unless this
 *       is set (it should never be): previews must not use production supplier
 *       credentials.
 *   SUPPLIER_SYNC_CRON_SECRET
 *       Bearer token the scheduler presents to /api/cron/supplier-sync.
 *   SUPPLIER_SESSION_KEY
 *       32 bytes (base64 or 64 hex chars) to encrypt the stored portal session.
 *       Optional: without it the session is not persisted between runs.
 *   SUPPLIER_ALERTS_TO
 *       Alert recipient; defaults to ORDER_NOTIFICATIONS_TO's recipient.
 *   SUPPLIER_SYNC_USER_AGENT
 *       Optional override. The default identifies the integration honestly.
 */

export interface SupplierCredentials {
  email: string;
  password: string;
}

export const DEFAULT_USER_AGENT = "KROV-Inventory-Sync/1.0 (authorized wholesale inventory check)";

/** Null when either value is missing. The values are never logged. */
export function getEclipseCredentials(env: NodeJS.ProcessEnv = process.env): SupplierCredentials | null {
  const email = env.ECLIPSE_PORTAL_EMAIL?.trim();
  const password = env.ECLIPSE_PORTAL_PASSWORD;
  if (!email || !password) return null;
  return { email, password };
}

export type LiveFetchGate =
  | { allowed: true }
  | { allowed: false; reason: "live_fetch_disabled" | "preview_deployment" };

/**
 * May this process send any request to a supplier? Decided by the environment
 * only, before (and independently of) the database switches.
 */
export function liveFetchGate(env: NodeJS.ProcessEnv = process.env): LiveFetchGate {
  if (env.SUPPLIER_SYNC_LIVE_FETCH !== "true") return { allowed: false, reason: "live_fetch_disabled" };
  if (env.VERCEL_ENV === "preview" && env.SUPPLIER_SYNC_ALLOW_PREVIEW !== "true") {
    return { allowed: false, reason: "preview_deployment" };
  }
  return { allowed: true };
}

export function getCronSecret(env: NodeJS.ProcessEnv = process.env): string | null {
  const secret = env.SUPPLIER_SYNC_CRON_SECRET?.trim();
  // A short secret is as good as none.
  return secret && secret.length >= 32 ? secret : null;
}

export function getUserAgent(env: NodeJS.ProcessEnv = process.env): string {
  return env.SUPPLIER_SYNC_USER_AGENT?.trim() || DEFAULT_USER_AGENT;
}
