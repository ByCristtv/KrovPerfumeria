import { describe, expect, it, vi } from "vitest";
import { buildAlertEmail, createEmailAlertNotifier } from "./alerts";

describe("supplier alert notifier", () => {
  const email = () => ({ send: vi.fn(async () => ({ ok: true as const, id: "1" })) });

  it("sends only when the database claim says so (dedupe / throttle)", async () => {
    const svc = email();
    const claim = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const n = createEmailAlertNotifier({ email: svc, to: "owner@example.test", supplierName: "Eclipse", adminUrl: "https://x/admin/proveedores", claim });
    await n.raise("blocked", "HTTP 429");
    await n.raise("blocked", "HTTP 429");
    expect(svc.send).toHaveBeenCalledTimes(1);
  });

  it("never throws, even when the claim or the email fails", async () => {
    const n = createEmailAlertNotifier({
      email: { send: vi.fn(async () => ({ ok: false as const, error: "down" })) },
      to: "o@x.test",
      supplierName: "Eclipse",
      adminUrl: "/a",
      claim: vi.fn(async () => {
        throw new Error("db");
      }),
    });
    await expect(n.raise("stale", "x")).resolves.toBeUndefined();
  });

  it("sends nothing without an email service or recipient", async () => {
    const svc = email();
    const n = createEmailAlertNotifier({ email: svc, to: null, supplierName: "E", adminUrl: "/a", claim: async () => true });
    await n.raise("auth_failed", "x");
    await n.recovered(["stale"]);
    expect(svc.send).not.toHaveBeenCalled();
  });

  it("escapes the detail and contains only operational facts", () => {
    const msg = buildAlertEmail({ supplierName: "Eclipse", type: "quarantined", detail: "<script>x</script>", adminUrl: "https://x", at: new Date("2026-11-30T00:00:00Z") });
    expect(msg.html).not.toContain("<script>x</script>");
    expect(msg.subject).toContain("cuarentena");
  });
});
