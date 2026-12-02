import { describe, expect, it, vi } from "vitest";
import { refreshSupplierStockForCheckout, type CheckoutRefreshDeps } from "./checkoutRefresh";
import type { SyncOutcome } from "./syncService";

/** A fake clock: sleep() advances time instantly, so budgets are testable. */
function deps(over: Partial<CheckoutRefreshDeps> = {}) {
  let t = 0;
  const base: CheckoutRefreshDeps = {
    targets: vi.fn(async () => ["eclipse"]),
    runSync: vi.fn(async (): Promise<SyncOutcome> => ({ status: "succeeded", runId: "r1" })),
    isRunning: vi.fn(async () => false),
    sleep: vi.fn(async (ms: number) => {
      t += ms;
    }),
    // The sync always wins the race unless a test says otherwise.
    timer: vi.fn(() => new Promise<void>(() => {})),
    now: () => t,
  };
  return { ...base, ...over, advance: (ms: number) => (t += ms) };
}

const ITEMS = [{ variant_id: "v1", quantity: 2 }];

describe("refreshSupplierStockForCheckout", () => {
  it("does nothing for a cart that needs no supplier data", async () => {
    const d = deps({ targets: vi.fn(async () => []) });
    expect(await refreshSupplierStockForCheckout(d, ITEMS)).toEqual([{ code: null, result: "not_needed" }]);
    expect(d.runSync).not.toHaveBeenCalled();
  });

  it("never asks the database for an empty cart", async () => {
    const d = deps();
    await refreshSupplierStockForCheckout(d, []);
    expect(d.targets).not.toHaveBeenCalled();
  });

  it("runs one sync per supplier the cart relies on", async () => {
    const d = deps();
    expect(await refreshSupplierStockForCheckout(d, ITEMS)).toEqual([{ code: "eclipse", result: "synced" }]);
    expect(d.targets).toHaveBeenCalledWith(ITEMS);
    expect(d.runSync).toHaveBeenCalledWith("eclipse");
  });

  it("reports a database skip (fresh, rate limited, paused...) without retrying", async () => {
    const d = deps({ runSync: vi.fn(async (): Promise<SyncOutcome> => ({ status: "skipped", reason: "rate_limited" })) });
    expect(await refreshSupplierStockForCheckout(d, ITEMS)).toEqual([
      { code: "eclipse", result: "skipped", detail: "rate_limited" },
    ]);
    expect(d.runSync).toHaveBeenCalledTimes(1);
  });

  it("reports a failed or blocked sync and lets the order go ahead", async () => {
    const d = deps({
      runSync: vi.fn(async (): Promise<SyncOutcome> => ({ status: "blocked", runId: "r", reason: "blocked" })),
    });
    expect(await refreshSupplierStockForCheckout(d, ITEMS)).toEqual([
      { code: "eclipse", result: "failed", detail: "blocked" },
    ]);
  });

  it("waits for a run already in progress instead of starting a second one", async () => {
    let polls = 0;
    const d = deps({
      runSync: vi.fn(async (): Promise<SyncOutcome> => ({ status: "skipped", reason: "already_running" })),
      isRunning: vi.fn(async () => ++polls < 3),
    });
    expect(await refreshSupplierStockForCheckout(d, ITEMS)).toEqual([{ code: "eclipse", result: "waited" }]);
    expect(d.runSync).toHaveBeenCalledTimes(1);
    expect(d.isRunning).toHaveBeenCalledTimes(3);
  });

  it("stops waiting for someone else's run when the budget is spent", async () => {
    const d = deps({
      runSync: vi.fn(async (): Promise<SyncOutcome> => ({ status: "skipped", reason: "already_running" })),
      isRunning: vi.fn(async () => true),
    });
    expect(await refreshSupplierStockForCheckout(d, ITEMS, 5_000)).toEqual([{ code: "eclipse", result: "timeout" }]);
    expect(d.isRunning).toHaveBeenCalledTimes(5);
  });

  it("does not hold the customer past the budget for a slow sync", async () => {
    const d = deps({
      runSync: vi.fn(() => new Promise<SyncOutcome>(() => {})), // never settles
      timer: vi.fn(async () => {}),
    });
    expect(await refreshSupplierStockForCheckout(d, ITEMS, 3_000)).toEqual([{ code: "eclipse", result: "timeout" }]);
    expect(d.timer).toHaveBeenCalledWith(3_000);
  });

  it("never throws: a database or runner error is reported, not raised", async () => {
    const broken = deps({ targets: vi.fn(async () => Promise.reject(new Error("PGRST202"))) });
    expect(await refreshSupplierStockForCheckout(broken, ITEMS)).toEqual([
      { code: null, result: "error", detail: "PGRST202" },
    ]);

    const throwing = deps({ runSync: vi.fn(() => Promise.reject(new Error("boom"))) });
    expect(await refreshSupplierStockForCheckout(throwing, ITEMS)).toEqual([
      { code: "eclipse", result: "failed", detail: "boom" },
    ]);
  });

  it("skips a supplier it has no runner for", async () => {
    const d = deps({ targets: vi.fn(async () => ["other"]), runSync: vi.fn(() => undefined) });
    expect(await refreshSupplierStockForCheckout(d, ITEMS)).toEqual([{ code: "other", result: "no_runner" }]);
  });
});
