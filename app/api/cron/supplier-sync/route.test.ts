import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { runEclipseSync } = vi.hoisted(() => ({
  runEclipseSync: vi.fn(async () => ({ status: "skipped" as const, reason: "not_due" })),
}));
vi.mock("@/lib/suppliers/server", () => ({ runEclipseSync }));

import { GET, POST } from "./route";

const SECRET = "s".repeat(40);
const req = (auth?: string) =>
  new NextRequest("https://krov.test/api/cron/supplier-sync", {
    method: "POST",
    headers: auth ? { authorization: auth } : {},
  });

describe("/api/cron/supplier-sync", () => {
  beforeEach(() => {
    runEclipseSync.mockClear();
    vi.stubEnv("SUPPLIER_SYNC_CRON_SECRET", SECRET);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("answers 503 to everyone when no secret is configured (no open mode)", async () => {
    vi.stubEnv("SUPPLIER_SYNC_CRON_SECRET", "");
    const res = await POST(req(`Bearer ${SECRET}`));
    expect(res.status).toBe(503);
    expect(runEclipseSync).not.toHaveBeenCalled();
  });

  it.each([undefined, "Bearer wrong", `Basic ${SECRET}`, `Bearer ${SECRET}x`])("rejects %s with 401", async (auth) => {
    const res = await POST(req(auth));
    expect(res.status).toBe(401);
    expect(runEclipseSync).not.toHaveBeenCalled();
  });

  it("runs a cron-triggered sync with the right bearer (GET or POST)", async () => {
    const res = await POST(req(`Bearer ${SECRET}`));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "skipped", reason: "not_due" });
    expect(runEclipseSync).toHaveBeenCalledWith("cron", null);
    await GET(req(`Bearer ${SECRET}`));
    expect(runEclipseSync).toHaveBeenCalledTimes(2);
  });
});
