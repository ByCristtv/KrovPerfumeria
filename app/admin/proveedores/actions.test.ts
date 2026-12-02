import { beforeEach, describe, expect, it, vi } from "vitest";

const { createClientMock, revalidatePathMock, runEclipseSyncMock } = vi.hoisted(() => ({
  createClientMock: vi.fn(),
  revalidatePathMock: vi.fn(),
  runEclipseSyncMock: vi.fn(),
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: createClientMock }));
vi.mock("next/cache", () => ({ revalidatePath: revalidatePathMock }));
vi.mock("@/lib/suppliers/server", () => ({ runEclipseSync: runEclipseSyncMock }));

import {
  confirmSupplierMappingAction,
  markSupplierAllocationFulfilledAction,
  removeSupplierMappingAction,
  resumeSupplierSyncAction,
  runSupplierSyncAction,
  updateSupplierMappingAction,
  updateSupplierSettingsAction,
} from "./actions";

const SUP = "11111111-1111-4111-8111-111111111111";
const SP = "22222222-2222-4222-8222-222222222222";
const VAR = "33333333-3333-4333-8333-333333333333";

function makeClient(opts: { user?: { id: string } | null; role?: string; rpc?: { data: unknown; error: unknown } } = {}) {
  const rpc = vi.fn(async () => opts.rpc ?? { data: true, error: null });
  const client = {
    auth: { getUser: async () => ({ data: { user: opts.user === undefined ? { id: "admin-1" } : opts.user } }) },
    from: vi.fn(() => {
      const b: Record<string, unknown> = {};
      b.select = () => b;
      b.eq = () => b;
      b.single = async () => ({ data: { role: opts.role ?? "admin" }, error: null });
      return b;
    }),
    rpc,
  };
  createClientMock.mockResolvedValue(client);
  return client;
}

beforeEach(() => {
  createClientMock.mockReset();
  revalidatePathMock.mockReset();
  runEclipseSyncMock.mockReset();
});

describe("supplier admin actions: permissions", () => {
  it.each([
    ["no session", { user: null }],
    ["a customer", { role: "customer" }],
    ["a wholesale buyer", { role: "wholesale" }],
  ])("refuse %s and touch nothing", async (_label, opts) => {
    const client = makeClient(opts as never);
    const results = await Promise.all([
      runSupplierSyncAction("manual"),
      updateSupplierSettingsAction(SUP, { purchasing_enabled: true }),
      resumeSupplierSyncAction(SUP),
      confirmSupplierMappingAction({ supplierProductId: SP, variantId: VAR }),
      updateSupplierMappingAction({ linkId: SP, sellingEnabled: true, maxUnits: null }),
      removeSupplierMappingAction(SP),
      markSupplierAllocationFulfilledAction(SP),
    ]);
    for (const r of results) expect(r.ok).toBe(false);
    expect(client.rpc).not.toHaveBeenCalled();
    expect(runEclipseSyncMock).not.toHaveBeenCalled();
  });
});

describe("supplier admin actions: validation before any database call", () => {
  it("rejects unknown settings and malformed ids", async () => {
    const client = makeClient();
    expect((await updateSupplierSettingsAction(SUP, { drop_table: 1 })).ok).toBe(false);
    expect((await updateSupplierSettingsAction("nope", { is_enabled: true })).ok).toBe(false);
    expect((await confirmSupplierMappingAction({ supplierProductId: "x", variantId: VAR })).ok).toBe(false);
    expect((await confirmSupplierMappingAction({ supplierProductId: SP, variantId: VAR, maxUnits: 99 })).ok).toBe(false);
    expect((await runSupplierSyncAction("cron" as never)).ok).toBe(false);
    expect(client.rpc).not.toHaveBeenCalled();
  });
});

describe("supplier admin actions: admin path", () => {
  it("passes the settings through the is_admin()-gated RPC and revalidates the storefront on selling switches", async () => {
    const client = makeClient();
    const r = await updateSupplierSettingsAction(SUP, { purchasing_enabled: false });
    expect(r.ok).toBe(true);
    expect(client.rpc).toHaveBeenCalledWith("admin_update_supplier_settings", {
      p_supplier_id: SUP,
      p_settings: { purchasing_enabled: false },
    });
    expect(revalidatePathMock).toHaveBeenCalledWith("/");
  });

  it("maps a size mismatch to a clear Spanish message", async () => {
    makeClient({ rpc: { data: null, error: { message: "mapping: size mismatch (supplier 100 ml, KROV 50 ml)" } } });
    const r = await confirmSupplierMappingAction({ supplierProductId: SP, variantId: VAR });
    expect(r).toEqual({ ok: false, message: expect.stringContaining("tamaño") });
  });

  it("runs a manual sync as the calling admin and reports a skip honestly", async () => {
    makeClient();
    runEclipseSyncMock.mockResolvedValue({ status: "skipped", reason: "live_fetch_disabled" });
    const r = await runSupplierSyncAction("dry_run");
    expect(runEclipseSyncMock).toHaveBeenCalledWith("dry_run", "admin-1");
    expect(r.ok).toBe(false);
    expect(r.message).toContain("SUPPLIER_SYNC_LIVE_FETCH");
  });
});
