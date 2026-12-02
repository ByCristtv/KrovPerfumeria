import type { SupabaseClient } from "@supabase/supabase-js";
import type {
  BeginSyncResult,
  QuarantineReason,
  StoredSession,
  SupplierCatalogItem,
  SyncTrigger,
} from "./types";
import { decryptSession, encryptSession } from "./session";

/**
 * The database contract of the sync (migration 20261130000200), and nothing
 * else. Runs with the SERVICE-ROLE client: these RPCs are executable by
 * service_role only, and supplier_sessions has no policy at all.
 *
 * The RPCs and tables are not in the generated Database type until
 * `pnpm update-types` runs after the migrations, so the client is used untyped
 * HERE and nowhere else (same escape hatch as lib/notifications/store.ts).
 */

export type FinishStatus = "failed" | "blocked" | "quarantined" | "dry_run";

export interface FinishDetails {
  http_status?: number;
  error_code?: string;
  error_message?: string;
  rows_found?: number;
  rows_valid?: number;
  rows_invalid?: number;
  duplicate_ids?: number;
  warnings?: string[];
  quarantine_reasons?: QuarantineReason[];
  snapshot_sha256?: string;
  parser_version?: string;
  summary?: Record<string, unknown>;
  auth_ok?: boolean;
  items?: SupplierCatalogItem[];
}

export interface FinishResult {
  recorded: boolean;
  consecutive_failures?: number;
  auth_failure_count?: number;
  paused_reason?: string | null;
  last_success_at?: string | null;
  max_snapshot_age_minutes?: number;
}

export type ApplyResult =
  | {
      applied: true;
      status: "succeeded";
      rows_valid: number;
      rows_invalid: number;
      products_added: number;
      products_changed: number;
      products_missing: number;
      products_relisted: number;
      mapped_affected: number;
    }
  | { applied: false; status: "quarantined"; reasons: QuarantineReason[] };

export interface SupplierSyncStore {
  begin(code: string, trigger: SyncTrigger, actorId: string | null): Promise<BeginSyncResult>;
  apply(
    runId: string,
    items: SupplierCatalogItem[],
    meta: { snapshot_sha256: string; parser_version: string; rows_found: number; warnings: string[] }
  ): Promise<ApplyResult>;
  finish(runId: string, status: FinishStatus, details: FinishDetails): Promise<FinishResult>;
  loadSession(supplierId: string): Promise<StoredSession | null>;
  saveSession(supplierId: string, session: StoredSession): Promise<void>;
  clearSession(supplierId: string): Promise<void>;
  claimAlert(supplierId: string, type: string, detail: string, throttleMinutes: number): Promise<boolean>;
  resolveAlerts(supplierId: string): Promise<string[]>;
}

export class SupplierStoreError extends Error {}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = SupabaseClient<any, any, any>;

export function createSupplierSyncStore(
  client: SupabaseClient,
  sessionKey: Buffer | null
): SupplierSyncStore {
  const db = client as unknown as Untyped;

  async function rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
    const { data, error } = await db.rpc(fn, args);
    if (error) throw new SupplierStoreError(`${fn}: ${error.message}`);
    return data as T;
  }

  return {
    begin: (code, trigger, actorId) =>
      rpc<BeginSyncResult>("begin_supplier_sync", {
        p_supplier_code: code,
        p_trigger: trigger,
        p_actor: actorId,
      }),

    apply: (runId, items, meta) =>
      rpc<ApplyResult>("apply_supplier_snapshot", { p_run_id: runId, p_items: items, p_meta: meta }),

    finish: (runId, status, details) =>
      rpc<FinishResult>("finish_supplier_sync", { p_run_id: runId, p_status: status, p_details: details }),

    async loadSession(supplierId) {
      if (!sessionKey) return null;
      const { data, error } = await db
        .from("supplier_sessions")
        .select("cookie_ciphertext")
        .eq("supplier_id", supplierId)
        .maybeSingle();
      if (error || !data) return null;
      return decryptSession(String(data.cookie_ciphertext), sessionKey);
    },

    async saveSession(supplierId, session) {
      // No key = no persistence: the next run logs in again. Never store plaintext.
      if (!sessionKey) return;
      const now = new Date().toISOString();
      const { error } = await db.from("supplier_sessions").upsert(
        {
          supplier_id: supplierId,
          cookie_ciphertext: encryptSession(session, sessionKey),
          last_used_at: now,
          expires_hint_at: session.expiresAt,
        },
        { onConflict: "supplier_id" }
      );
      if (error) throw new SupplierStoreError(`supplier_sessions upsert: ${error.message}`);
    },

    async clearSession(supplierId) {
      const { error } = await db.from("supplier_sessions").delete().eq("supplier_id", supplierId);
      if (error) throw new SupplierStoreError(`supplier_sessions delete: ${error.message}`);
    },

    claimAlert: (supplierId, type, detail, throttleMinutes) =>
      rpc<boolean>("claim_supplier_alert", {
        p_supplier_id: supplierId,
        p_alert_type: type,
        p_detail: detail,
        p_throttle_minutes: throttleMinutes,
      }),

    resolveAlerts: async (supplierId) =>
      (await rpc<string[] | null>("resolve_supplier_alerts", { p_supplier_id: supplierId })) ?? [],
  };
}
