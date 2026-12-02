import type { SyncOutcome } from "./syncService";

/**
 * "Continuar al pago" with supplier units in the cart: make sure the supplier
 * data place_order is about to trust is recent.
 *
 *   1. Ask the database which suppliers this cart needs refreshed
 *      (supplier_checkout_refresh_targets): only when a line asks for more than
 *      KROV's own bottles of a LINKED variant, supplier selling is live, and the
 *      last applied catalog is older than suppliers.checkout_refresh_minutes.
 *      A cart of KROV's own stock never touches the supplier.
 *   2. Run one sync per such supplier with trigger 'checkout'. The database
 *      re-decides under the supplier lock (switches, pause, the single-run lease,
 *      'fresh', and at most one checkout-started run every 2 minutes).
 *   3. If a run is already in progress (the schedule, an admin, another
 *      customer), wait for it instead of starting a second one.
 *
 * Everything is bounded by `budgetMs`, and NOTHING here can fail the checkout:
 * on any problem the order goes ahead and place_order decides on the data it
 * has - it refuses supplier units on stale data (max_snapshot_age_minutes) and
 * re-checks every unit under a lock, so a slow or blocked portal can only make
 * an item unavailable, never oversell it.
 *
 * Pure orchestration over injected I/O so every branch is unit-tested; the
 * wiring lives in lib/suppliers/server.ts.
 */

export interface CheckoutRefreshItem {
  variant_id: string;
  quantity: number;
}

export interface CheckoutRefreshDeps {
  /** supplier codes the cart needs refreshed (RPC supplier_checkout_refresh_targets). */
  targets(items: readonly CheckoutRefreshItem[]): Promise<string[]>;
  /** One sync with trigger 'checkout'; undefined when no runner exists for the code. */
  runSync(code: string): Promise<SyncOutcome> | undefined;
  /** Whether a run of this supplier is in progress right now. */
  isRunning(code: string): Promise<boolean>;
  /** Pause between "is it still running?" polls. */
  sleep(ms: number): Promise<void>;
  /** Resolves after `ms` of real time: the cap on how long a sync may hold the customer. */
  timer(ms: number): Promise<void>;
  now(): number;
}

export type CheckoutRefreshResult =
  | { code: string; result: "synced" | "skipped" | "failed" | "waited" | "timeout" | "no_runner"; detail?: string }
  | { code: null; result: "not_needed" | "error"; detail?: string };

/** Default total wait a customer can be held for, in ms. */
export const CHECKOUT_REFRESH_BUDGET_MS = 20_000;
const POLL_MS = 1_000;

const TIMEOUT: unique symbol = Symbol("timeout");

export async function refreshSupplierStockForCheckout(
  deps: CheckoutRefreshDeps,
  items: readonly CheckoutRefreshItem[],
  budgetMs: number = CHECKOUT_REFRESH_BUDGET_MS
): Promise<CheckoutRefreshResult[]> {
  const deadline = deps.now() + budgetMs;
  const remaining = () => Math.max(0, deadline - deps.now());

  let codes: string[];
  try {
    codes = items.length === 0 ? [] : await deps.targets(items);
  } catch (err) {
    return [{ code: null, result: "error", detail: message(err) }];
  }
  if (codes.length === 0) return [{ code: null, result: "not_needed" }];

  const results: CheckoutRefreshResult[] = [];
  for (const code of codes) {
    try {
      const run = deps.runSync(code);
      if (!run) {
        results.push({ code, result: "no_runner" });
        continue;
      }
      const outcome = await race(run, remaining(), deps);
      if (outcome === TIMEOUT) {
        // The run carries on by itself (its lease ends it at worst); the
        // customer does not wait any longer for it.
        results.push({ code, result: "timeout" });
        continue;
      }
      if (outcome.status === "skipped" && outcome.reason === "already_running") {
        results.push({ code, result: await waitForRun(deps, code, remaining) });
        continue;
      }
      results.push(
        outcome.status === "succeeded"
          ? { code, result: "synced" }
          : outcome.status === "skipped"
            ? { code, result: "skipped", detail: outcome.reason }
            : { code, result: "failed", detail: outcome.reason ?? outcome.status }
      );
    } catch (err) {
      results.push({ code, result: "failed", detail: message(err) });
    }
  }
  return results;
}

async function race(
  work: Promise<SyncOutcome>,
  ms: number,
  deps: CheckoutRefreshDeps
): Promise<SyncOutcome | typeof TIMEOUT> {
  if (ms <= 0) return TIMEOUT;
  const timedOut = deps.timer(ms).then((): typeof TIMEOUT => TIMEOUT);
  return Promise.race<SyncOutcome | typeof TIMEOUT>([work, timedOut]);
}

async function waitForRun(
  deps: CheckoutRefreshDeps,
  code: string,
  remaining: () => number
): Promise<"waited" | "timeout"> {
  while (remaining() > 0) {
    if (!(await deps.isRunning(code))) return "waited";
    await deps.sleep(Math.min(POLL_MS, remaining()));
  }
  return "timeout";
}

function message(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 200);
}
