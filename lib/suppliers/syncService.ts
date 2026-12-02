import { createHash } from "node:crypto";
import type { LiveFetchGate } from "./env";
import type { SupplierAlertNotifier, SupplierAlertType } from "./alerts";
import type { FinishDetails, FinishResult, FinishStatus, SupplierSyncStore } from "./store";
import type {
  ParsedCatalog,
  QuarantineReason,
  SupplierCatalogItem,
  SupplierCatalogSource,
  SyncTrigger,
} from "./types";
import { validateSnapshot, type RejectCode } from "./validation";

/**
 * One supplier synchronization, end to end. Supplier-agnostic: the supplier is
 * whatever SupplierCatalogSource it is given.
 *
 *   0. Environment gate (SUPPLIER_SYNC_LIVE_FETCH, never on Preview). Closed ->
 *      nothing happens, not even a run row.
 *   1. begin_supplier_sync: the lease + every database switch, cadence and
 *      cooldown. Refused -> "skipped".
 *   2. Fetch with the stored session (or one legitimate login).
 *   3. Parse, validate (lib/suppliers/validation.ts).
 *   4. Clean -> apply_supplier_snapshot (re-validated and applied atomically in
 *      the database). Suspicious -> quarantined. Unusable -> failed / blocked.
 *      Dry run -> structure report only, never applied.
 *   5. Alerts, deduplicated in the database.
 *
 * A failed run never touches the applied catalog. Errors are caught and
 * recorded; this function does not throw for supplier or database problems,
 * so the caller (cron route, admin action) can always answer.
 */

export type SyncOutcome =
  | { status: "skipped"; reason: string }
  | {
      status: "succeeded" | "quarantined" | "failed" | "blocked" | "dry_run";
      runId: string;
      reason?: string;
      summary?: Record<string, unknown>;
    };

export interface SyncDeps {
  store: SupplierSyncStore;
  source: SupplierCatalogSource;
  gate: LiveFetchGate;
  /** Built once the supplier id is known (alerts are per supplier). */
  notifierFor: (supplierId: string) => SupplierAlertNotifier;
}

export interface SyncRequest {
  supplierCode: string;
  trigger: SyncTrigger;
  actorId?: string | null;
}

/** Consecutive failed / quarantined runs before "repeated_failures" is raised. */
export const REPEATED_FAILURE_THRESHOLD = 3;

const PARSER_FAILURES: ReadonlySet<RejectCode> = new Set(["structure_changed", "unparsed_rows", "truncated_response"]);

/** Stable fingerprint of a snapshot: same rows, same hash, whatever the order. */
export function snapshotHash(items: readonly SupplierCatalogItem[]): string {
  const sorted = [...items].sort((a, b) => (a.external_id < b.external_id ? -1 : a.external_id > b.external_id ? 1 : 0));
  return createHash("sha256").update(JSON.stringify(sorted)).digest("hex");
}

function issueCounts(parsed: ParsedCatalog): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const issue of parsed.issues) counts[issue.code] = (counts[issue.code] ?? 0) + 1;
  return counts;
}

function blockingIssues(parsed: ParsedCatalog): number {
  return parsed.issues.filter((i) => i.code !== "invalid_price").length;
}

function sanitize(message: string): string {
  // Defence in depth: fetcher/store messages are fixed strings already, but
  // nothing that looks like a cookie or an email ever reaches a log or a row.
  return message
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "<email>")
    .replace(/(cookie|set-cookie|password|pass)\s*[:=]\s*\S+/gi, "$1=<redacted>")
    .slice(0, 480);
}

export async function runSupplierSync(deps: SyncDeps, req: SyncRequest): Promise<SyncOutcome> {
  if (!deps.gate.allowed) return { status: "skipped", reason: deps.gate.reason };

  let begin;
  try {
    begin = await deps.store.begin(req.supplierCode, req.trigger, req.actorId ?? null);
  } catch (err) {
    console.error("[suppliers] begin failed", { error: sanitize(err instanceof Error ? err.message : String(err)) });
    return { status: "skipped", reason: "begin_failed" };
  }
  if (!begin.started) return { status: "skipped", reason: begin.reason };

  const { run_id: runId, supplier_id: supplierId, config, previous } = begin;
  const notifier = deps.notifierFor(supplierId);
  const isDry = req.trigger === "dry_run";
  const alerts: Array<[SupplierAlertType, string]> = [];

  async function finish(status: FinishStatus, details: FinishDetails): Promise<FinishResult | null> {
    try {
      return await deps.store.finish(runId, status, {
        ...details,
        error_message: details.error_message ? sanitize(details.error_message) : undefined,
        parser_version: deps.source.parserVersion,
      });
    } catch (err) {
      // The lease expires by itself (10 min) if even this fails.
      console.error("[suppliers] finish failed", { runId, error: sanitize(err instanceof Error ? err.message : String(err)) });
      return null;
    }
  }

  function afterFailure(result: FinishResult | null) {
    if (!result) return;
    if (result.paused_reason === "auth_failed") alerts.push(["auth_failed", "Repeated login failures; sync paused."]);
    if (!isDry && (result.consecutive_failures ?? 0) >= REPEATED_FAILURE_THRESHOLD) {
      alerts.push(["repeated_failures", `${result.consecutive_failures} consecutive runs without an applied catalog.`]);
    }
    if (!isDry && result.max_snapshot_age_minutes) {
      const last = result.last_success_at ? Date.parse(result.last_success_at) : NaN;
      if (!Number.isFinite(last) || Date.now() - last > result.max_snapshot_age_minutes * 60_000) {
        alerts.push(["stale", "No applied catalog within the maximum snapshot age; supplier sales are stopped."]);
      }
    }
  }

  let outcome: SyncOutcome;
  try {
    // ── 2. fetch ───────────────────────────────────────────────────────────
    let session = null;
    try {
      session = await deps.store.loadSession(supplierId);
    } catch {
      session = null; // an unreadable session just means logging in again
    }
    const fetched = await deps.source.fetchCatalog({ session });
    if (fetched.kind !== "ok" && fetched.discardSession) {
      await deps.store.clearSession(supplierId).catch(() => undefined);
    }

    if (fetched.kind !== "ok") {
      const status: FinishStatus = fetched.kind === "blocked" ? "blocked" : "failed";
      const code = fetched.kind === "auth_failed" ? "auth_failed" : fetched.kind;
      const result = await finish(status, {
        http_status: fetched.httpStatus,
        error_code: code,
        error_message: fetched.detail,
      });
      if (status === "blocked") alerts.push(["blocked", fetched.detail]);
      afterFailure(result);
      outcome = { status, runId, reason: code };
    } else {
      if (fetched.session) {
        await deps.store.saveSession(supplierId, fetched.session).catch((err: unknown) =>
          console.error("[suppliers] session save failed", { error: sanitize(err instanceof Error ? err.message : String(err)) })
        );
      }

      // ── 3. parse + validate ──────────────────────────────────────────────
      const parsed = deps.source.parseCatalog(fetched.html, { maxReportedQty: config.max_reported_qty });
      const verdict = validateSnapshot(parsed, config, previous);
      const sha = snapshotHash(parsed.items);
      const base: FinishDetails = {
        http_status: fetched.httpStatus,
        rows_found: parsed.rowsFound,
        rows_valid: parsed.items.length,
        rows_invalid: blockingIssues(parsed),
        duplicate_ids: parsed.duplicateIds.length,
        warnings: verdict.warnings,
        snapshot_sha256: sha,
        auth_ok: true,
      };

      if (isDry) {
        // ── dry run: report the structure, apply nothing ───────────────────
        const summary = {
          verdict: verdict.verdict,
          reasons: verdict.verdict === "quarantine" ? verdict.reasons : [],
          reject_code: verdict.verdict === "reject" ? verdict.rejectCode : null,
          session_reused: fetched.sessionReused,
          signals: parsed.signals,
          structure: parsed.structure,
          issues: issueCounts(parsed),
        };
        await finish("dry_run", { ...base, summary });
        if (verdict.verdict === "reject" && verdict.rejectCode === "blocked") alerts.push(["blocked", verdict.detail]);
        outcome = { status: "dry_run", runId, summary };
      } else if (verdict.verdict === "reject") {
        const blocked = verdict.rejectCode === "blocked";
        const result = await finish(blocked ? "blocked" : "failed", {
          ...base,
          error_code: verdict.rejectCode === "session_expired" ? "auth_failed" : verdict.rejectCode,
          error_message: verdict.detail,
        });
        if (blocked) alerts.push(["blocked", verdict.detail]);
        if (PARSER_FAILURES.has(verdict.rejectCode)) alerts.push(["parser_failure", verdict.detail]);
        afterFailure(result);
        outcome = { status: blocked ? "blocked" : "failed", runId, reason: verdict.rejectCode };
      } else if (verdict.verdict === "quarantine") {
        const result = await finish("quarantined", {
          ...base,
          error_code: "quarantined",
          quarantine_reasons: verdict.reasons,
          items: parsed.items,
        });
        alerts.push(["quarantined", verdict.reasons.join(", ")]);
        afterFailure(result);
        outcome = { status: "quarantined", runId, reason: verdict.reasons.join(",") };
      } else {
        // ── 4. apply (the database validates again) ───────────────────────
        const applied = await deps.store.apply(runId, parsed.items, {
          snapshot_sha256: sha,
          parser_version: deps.source.parserVersion,
          rows_found: parsed.rowsFound,
          warnings: verdict.warnings,
        });
        if (applied.applied) {
          const resolved = await deps.store.resolveAlerts(supplierId).catch(() => [] as string[]);
          await notifier.recovered(resolved);
          outcome = {
            status: "succeeded",
            runId,
            summary: {
              rows_valid: applied.rows_valid,
              products_added: applied.products_added,
              products_changed: applied.products_changed,
              products_missing: applied.products_missing,
              products_relisted: applied.products_relisted,
              mapped_affected: applied.mapped_affected,
            },
          };
        } else {
          const reasons = (applied.reasons ?? []) as QuarantineReason[];
          alerts.push(["quarantined", `database: ${reasons.join(", ")}`]);
          outcome = { status: "quarantined", runId, reason: reasons.join(",") };
        }
      }
    }
  } catch (err) {
    const message = sanitize(err instanceof Error ? err.message : String(err));
    console.error("[suppliers] sync run failed", { runId, error: message });
    const result = await finish(isDry ? "dry_run" : "failed", { error_code: "internal_error", error_message: message });
    afterFailure(result);
    outcome = { status: isDry ? "dry_run" : "failed", runId, reason: "internal_error" };
  }

  for (const [type, detail] of alerts) await notifier.raise(type, detail);
  return outcome;
}
