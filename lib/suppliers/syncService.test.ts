import { describe, expect, it, vi } from "vitest";
import { runSupplierSync, snapshotHash, type SyncDeps } from "./syncService";
import type { SupplierSyncStore } from "./store";
import type { BeginSyncResult, FetchOutcome, SupplierCatalogSource } from "./types";
import { parseEclipseCatalog } from "./eclipse/parser";
import { fixture, portalPage, row } from "./eclipse/__fixtures__/build";

const CONFIG = {
  min_catalog_rows: 3,
  max_catalog_drop_pct: 10,
  max_catalog_growth_pct: 50,
  max_mapped_zeroed_pct: 40,
  max_zero_share_increase_pts: 25,
  max_reported_qty: 1000,
  max_invalid_row_pct: 1,
  max_snapshot_age_minutes: 90,
};

function started(trigger: "cron" | "manual" | "dry_run" = "cron", previousCount: number | null = null): BeginSyncResult {
  return {
    started: true,
    run_id: "run-1",
    supplier_id: "sup-1",
    trigger,
    config: CONFIG,
    previous: { row_count: previousCount, items: [] },
  };
}

function setup(opts: {
  begin?: BeginSyncResult;
  fetch?: FetchOutcome;
  html?: string;
  apply?: Awaited<ReturnType<SupplierSyncStore["apply"]>> | Error;
  finish?: Awaited<ReturnType<SupplierSyncStore["finish"]>>;
  gate?: SyncDeps["gate"];
}) {
  const store = {
    begin: vi.fn(async () => opts.begin ?? started()),
    apply: vi.fn(async () => {
      if (opts.apply instanceof Error) throw opts.apply;
      return (
        opts.apply ?? {
          applied: true as const,
          status: "succeeded" as const,
          rows_valid: 5,
          rows_invalid: 0,
          products_added: 5,
          products_changed: 0,
          products_missing: 0,
          products_relisted: 0,
          mapped_affected: 0,
        }
      );
    }),
    finish: vi.fn(async () => opts.finish ?? { recorded: true, consecutive_failures: 1, auth_failure_count: 0, paused_reason: null, last_success_at: new Date().toISOString(), max_snapshot_age_minutes: 90 }),
    loadSession: vi.fn(async () => ({ cookies: { s: "1" }, expiresAt: null })),
    saveSession: vi.fn(async () => undefined),
    clearSession: vi.fn(async () => undefined),
    claimAlert: vi.fn(async () => true),
    resolveAlerts: vi.fn(async () => ["stale"]),
  } satisfies SupplierSyncStore;

  const html = opts.html ?? portalPage(5);
  const source: SupplierCatalogSource = {
    code: "eclipse",
    parserVersion: "test-1",
    fetchCatalog: vi.fn(async () => opts.fetch ?? { kind: "ok" as const, html, httpStatus: 200, sessionReused: true, session: { cookies: { s: "2" }, expiresAt: null } }),
    parseCatalog: parseEclipseCatalog,
  };
  const notifier = { raise: vi.fn(async () => undefined), recovered: vi.fn(async () => undefined) };
  const deps: SyncDeps = { store, source, gate: opts.gate ?? { allowed: true }, notifierFor: () => notifier };
  return { store, source, notifier, run: (trigger: "cron" | "manual" | "dry_run" = "cron") => runSupplierSync(deps, { supplierCode: "eclipse", trigger }) };
}

describe("runSupplierSync", () => {
  it("does nothing at all when the environment gate is closed", async () => {
    const t = setup({ gate: { allowed: false, reason: "live_fetch_disabled" } });
    expect(await t.run()).toEqual({ status: "skipped", reason: "live_fetch_disabled" });
    expect(t.store.begin).not.toHaveBeenCalled();
    expect(t.source.fetchCatalog).not.toHaveBeenCalled();
  });

  it("does not contact the supplier when the database refuses the run", async () => {
    const t = setup({ begin: { started: false, reason: "paused" } });
    expect(await t.run()).toEqual({ status: "skipped", reason: "paused" });
    expect(t.source.fetchCatalog).not.toHaveBeenCalled();
  });

  it("applies a clean catalog, saves the session and sends one recovery email", async () => {
    const t = setup({});
    const out = await t.run();
    expect(out.status).toBe("succeeded");
    expect(t.store.apply).toHaveBeenCalledTimes(1);
    const [runId, items, meta] = t.store.apply.mock.calls[0] as unknown as [string, unknown[], Record<string, unknown>];
    expect(runId).toBe("run-1");
    expect(items).toHaveLength(5);
    expect(meta).toMatchObject({ parser_version: "test-1", rows_found: 5 });
    expect(t.store.saveSession).toHaveBeenCalledWith("sup-1", { cookies: { s: "2" }, expiresAt: null });
    expect(t.store.finish).not.toHaveBeenCalled();
    expect(t.notifier.recovered).toHaveBeenCalledWith(["stale"]);
  });

  it("quarantines a suspicious catalog without applying it", async () => {
    const rows = [row({ id: "1" }), row({ id: "1" }, 1), row({ id: "2" }, 2), row({}, 3)];
    const t = setup({ html: portalPage(rows) });
    const out = await t.run();
    expect(out.status).toBe("quarantined");
    expect(t.store.apply).not.toHaveBeenCalled();
    const [, status, details] = t.store.finish.mock.calls[0] as unknown as [string, string, Record<string, unknown>];
    expect(status).toBe("quarantined");
    expect(details.quarantine_reasons).toContain("duplicate_ids");
    expect(details.items).toHaveLength(4);
    expect(t.notifier.raise).toHaveBeenCalledWith("quarantined", expect.stringContaining("duplicate_ids"));
  });

  it("fails on a changed page structure and raises a parser alert (never 'all sold out')", async () => {
    const t = setup({ html: fixture("changed-structure.html") });
    const out = await t.run();
    expect(out).toMatchObject({ status: "failed", reason: "structure_changed" });
    expect(t.store.apply).not.toHaveBeenCalled();
    expect(t.notifier.raise).toHaveBeenCalledWith("parser_failure", expect.any(String));
  });

  it("records a block, pauses (database) and alerts", async () => {
    const t = setup({ fetch: { kind: "blocked", httpStatus: 429, detail: "HTTP 429" }, finish: { recorded: true, consecutive_failures: 1, paused_reason: "blocked" } });
    const out = await t.run();
    expect(out.status).toBe("blocked");
    expect(t.store.finish).toHaveBeenCalledWith("run-1", "blocked", expect.objectContaining({ error_code: "blocked", http_status: 429 }));
    expect(t.notifier.raise).toHaveBeenCalledWith("blocked", "HTTP 429");
  });

  it("records an auth failure; the pause alert fires only once the database paused", async () => {
    const t = setup({
      fetch: { kind: "auth_failed", detail: "rejected", discardSession: true },
      finish: { recorded: true, consecutive_failures: 1, auth_failure_count: 2, paused_reason: "auth_failed" },
    });
    await t.run();
    expect(t.store.clearSession).toHaveBeenCalledWith("sup-1");
    expect(t.store.finish).toHaveBeenCalledWith("run-1", "failed", expect.objectContaining({ error_code: "auth_failed" }));
    expect(t.notifier.raise).toHaveBeenCalledWith("auth_failed", expect.any(String));
  });

  it("raises repeated_failures and stale from the database's health answer", async () => {
    const t = setup({
      fetch: { kind: "network", detail: "timeout" },
      finish: { recorded: true, consecutive_failures: 3, paused_reason: null, last_success_at: "2026-01-01T00:00:00Z", max_snapshot_age_minutes: 90 },
    });
    await t.run();
    const types = t.notifier.raise.mock.calls.map((c) => (c as unknown as [string])[0]);
    expect(types).toEqual(expect.arrayContaining(["repeated_failures", "stale"]));
  });

  it("a dry run reports structure only and never applies", async () => {
    const t = setup({ begin: started("dry_run") });
    const out = await t.run("dry_run");
    expect(out.status).toBe("dry_run");
    expect(t.store.apply).not.toHaveBeenCalled();
    const [, status, details] = t.store.finish.mock.calls[0] as unknown as [string, string, { summary: unknown; items?: unknown }];
    expect(status).toBe("dry_run");
    expect(details.items).toBeUndefined();
    const summary = JSON.stringify(details.summary);
    expect(summary).not.toContain("Perfume 1");
    expect(summary).not.toContain("20000");
  });

  it("an apply error is recorded as a failed run", async () => {
    const t = setup({ apply: new Error("apply_supplier_snapshot: deadlock detected") });
    const out = await t.run();
    expect(out).toMatchObject({ status: "failed", reason: "internal_error" });
    expect(t.store.finish).toHaveBeenCalledWith("run-1", "failed", expect.objectContaining({ error_code: "internal_error" }));
  });

  it("the database quarantine (second line of defence) is reported and alerted", async () => {
    const t = setup({ apply: { applied: false, status: "quarantined", reasons: ["mapped_mass_zero"] } });
    const out = await t.run();
    expect(out.status).toBe("quarantined");
    expect(t.notifier.raise).toHaveBeenCalledWith("quarantined", expect.stringContaining("mapped_mass_zero"));
  });

  it("sanitizes anything that looks like an email or a credential before recording it", async () => {
    const t = setup({ apply: new Error("failed for owner@example.test password=hunter2 cookie: abc") });
    await t.run();
    const [, , details] = t.store.finish.mock.calls[0] as unknown as [string, string, { error_message: string }];
    expect(details.error_message).not.toContain("owner@example.test");
    expect(details.error_message).not.toContain("hunter2");
    expect(details.error_message).not.toContain("abc");
  });
});

describe("snapshotHash", () => {
  it("is order-independent and content-sensitive", () => {
    const a = parseEclipseCatalog(portalPage([row({ id: "1" }), row({ id: "2" }, 1)]), { maxReportedQty: 10 }).items;
    expect(snapshotHash(a)).toBe(snapshotHash([...a].reverse()));
    expect(snapshotHash(a)).not.toBe(snapshotHash([{ ...a[0], reported_qty: 99 }, a[1]]));
  });
});
