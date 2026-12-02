import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { getEmailService } from "@/lib/email/resendEmailService";
import { getAppBaseUrl, getEmailEnv } from "@/lib/email/env";
import { createEmailAlertNotifier, ALERT_THROTTLE_MINUTES } from "./alerts";
import { getEclipseCredentials, getUserAgent, liveFetchGate } from "./env";
import { createEclipseSource, ECLIPSE_SUPPLIER_CODE } from "./eclipse";
import { sessionKeyFromEnv } from "./session";
import { createSupplierSyncStore } from "./store";
import { runSupplierSync, type SyncOutcome } from "./syncService";
import {
  refreshSupplierStockForCheckout,
  type CheckoutRefreshItem,
  type CheckoutRefreshResult,
} from "./checkoutRefresh";
import type { SyncTrigger } from "./types";

/**
 * Composition root: wires the real service-role store, the Eclipse source, the
 * environment gate and the Resend notifier. The ONLY module that reads the
 * supplier secrets, and it is `server-only`, so importing it from a Client
 * Component fails the build.
 *
 * Callers: the cron route (trigger 'cron'), the admin actions ('manual',
 * 'dry_run') and the checkout route ('checkout', through
 * refreshSuppliersForCheckout). Every caller has already authenticated its
 * request, or - checkout - only asks for a run the database still gates.
 */
export async function runEclipseSync(
  trigger: SyncTrigger,
  actorId: string | null,
  opts: { timeoutMs?: number } = {}
): Promise<SyncOutcome> {
  const gate = liveFetchGate();
  if (!gate.allowed) return { status: "skipped", reason: gate.reason };

  const admin = createAdminClient();
  const store = createSupplierSyncStore(admin, sessionKeyFromEnv(process.env.SUPPLIER_SESSION_KEY));
  const source = createEclipseSource({
    credentials: getEclipseCredentials(),
    userAgent: getUserAgent(),
    timeoutMs: opts.timeoutMs,
  });

  let email = null;
  let to = process.env.SUPPLIER_ALERTS_TO?.trim() || null;
  try {
    const emailEnv = getEmailEnv(); // throws without RESEND_API_KEY
    email = getEmailService();
    to = to ?? emailEnv.to;
  } catch {
    email = null; // alerts are still recorded in supplier_alerts, just not emailed
  }
  let adminUrl = "/admin/proveedores";
  try {
    adminUrl = `${getAppBaseUrl()}/admin/proveedores`;
  } catch {
    /* relative link is still useful */
  }

  return runSupplierSync(
    {
      store,
      source,
      gate,
      notifierFor: (supplierId) =>
        createEmailAlertNotifier({
          email,
          to,
          supplierName: "Eclipse Perfumes",
          adminUrl,
          claim: (type, detail) => store.claimAlert(supplierId, type, detail, ALERT_THROTTLE_MINUTES),
        }),
    },
    { supplierCode: ECLIPSE_SUPPLIER_CODE, trigger, actorId }
  );
}

/** Per-request portal timeout for a checkout-started sync (a customer waits). */
const CHECKOUT_REQUEST_TIMEOUT_MS = 8_000;

/** Supplier code -> how to run a 'checkout' sync for it. */
const CHECKOUT_RUNNERS: Record<string, () => Promise<SyncOutcome>> = {
  [ECLIPSE_SUPPLIER_CODE]: () => runEclipseSync("checkout", null, { timeoutMs: CHECKOUT_REQUEST_TIMEOUT_MS }),
};

/**
 * Before place_order: refresh the supplier catalog when this cart relies on
 * supplier units and the data is older than the supplier's
 * checkout_refresh_minutes. See lib/suppliers/checkoutRefresh.ts. Never throws.
 */
export async function refreshSuppliersForCheckout(
  items: readonly CheckoutRefreshItem[]
): Promise<CheckoutRefreshResult[]> {
  if (!liveFetchGate().allowed) return [{ code: null, result: "not_needed", detail: "live_fetch_disabled" }];

  // Untyped like store.ts: the supplier RPCs/tables are not in the generated types yet.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any;
  const results = await refreshSupplierStockForCheckout(
    {
      async targets(lines) {
        const { data, error } = await admin.rpc("supplier_checkout_refresh_targets", {
          p_items: lines.map((l) => ({ variant_id: l.variant_id, quantity: l.quantity })),
        });
        if (error) throw new Error(error.message);
        return ((data ?? []) as Array<{ supplier_code: string }>).map((r) => r.supplier_code);
      },
      runSync: (code) => CHECKOUT_RUNNERS[code]?.(),
      async isRunning(code) {
        const { data, error } = await admin
          .from("supplier_sync_runs")
          .select("id, suppliers!inner(code)")
          .eq("suppliers.code", code)
          .eq("status", "running")
          .limit(1);
        if (error) throw new Error(error.message);
        return (data ?? []).length > 0;
      },
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      // unref: a timer that lost the race must not keep the process alive.
      timer: (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref?.()),
      now: () => Date.now(),
    },
    items
  );
  for (const r of results) {
    if (r.result !== "not_needed" && r.result !== "synced") {
      console.warn("[suppliers] checkout refresh", r);
    }
  }
  return results;
}
