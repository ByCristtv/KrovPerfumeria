// @vitest-environment node
import { gzipSync } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";

const GW = "33333333-3333-4333-8333-333333333333";
const BATCH = "77777777-7777-4777-8777-777777777777";
const REQ = "66666666-6666-4666-8666-666666666666";

const m = vi.hoisted(() => ({
  user: { id: "admin" } as { id: string } | null,
  role: "admin" as string | null,
  rpc: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: m.user } }) },
    from: () => ({ select: () => ({ eq: () => ({ single: async () => ({ data: m.role ? { role: m.role } : null }) }) }) }),
    rpc: m.rpc,
  }),
}));

import { POST } from "./route";

const igFile = (users: string[]) =>
  JSON.stringify(users.map((u) => ({ title: "", string_list_data: [{ href: `https://www.instagram.com/${u}`, value: u, timestamp: 1 }] })));

function request(parts: { platform?: string; requestId?: string; files?: [string, Blob][] }, headers: Record<string, string> = {}) {
  const body = new FormData();
  if (parts.platform) body.set("platform", parts.platform);
  if (parts.requestId) body.set("requestId", parts.requestId);
  for (const [name, blob] of parts.files ?? []) body.append("files", blob, name);
  return new Request(`https://shop.test/api/admin/giveaways/${GW}/imports`, {
    method: "POST",
    body,
    headers: { host: "shop.test", origin: "https://shop.test", ...headers },
  }) as unknown as import("next/server").NextRequest;
}
const ctx = { params: Promise.resolve({ id: GW }) };

beforeEach(() => {
  m.user = { id: "admin" };
  m.role = "admin";
  m.rpc.mockReset();
  m.rpc.mockImplementation(async (name: string) => {
    if (name === "admin_stage_giveaway_import") return { data: { batch_id: BATCH, status: "staging", replayed: false }, error: null };
    if (name === "admin_append_giveaway_import_records") return { data: { batch_id: BATCH, inserted: 1 }, error: null };
    if (name === "admin_finalize_giveaway_import") return { data: { batch_id: BATCH, status: "previewed", added: 2 }, error: null };
    return { data: null, error: null };
  });
});

describe("POST /api/admin/giveaways/:id/imports — access", () => {
  it("refuses a cross-origin request before touching the session", async () => {
    const res = await POST(request({ platform: "instagram", requestId: REQ }, { origin: "https://evil.test" }), ctx);
    expect(res.status).toBe(403);
    expect(m.rpc).not.toHaveBeenCalled();
  });

  it("refuses signed-out callers and customers", async () => {
    m.user = null;
    expect((await POST(request({ platform: "instagram", requestId: REQ }), ctx)).status).toBe(401);
    m.user = { id: "c" };
    m.role = "customer";
    expect((await POST(request({ platform: "instagram", requestId: REQ, files: [["f.json", new Blob(["[]"])]] }), ctx)).status).toBe(403);
    expect(m.rpc).not.toHaveBeenCalled();
  });

  it("validates platform and request id", async () => {
    expect((await POST(request({ platform: "facebook", requestId: REQ }), ctx)).status).toBe(400);
    expect((await POST(request({ platform: "instagram", requestId: "nope" }), ctx)).status).toBe(400);
  });
});

describe("POST /api/admin/giveaways/:id/imports — parsing on the server", () => {
  it("decompresses gzip uploads, parses them and stages normalized records in a preview", async () => {
    const gz = new Blob([gzipSync(Buffer.from(igFile(["Alpha", "beta", "alpha"])))]);
    const res = await POST(request({ platform: "instagram", requestId: REQ, files: [["followers_1.json", gz]] }), ctx);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.report.totals).toEqual({ total: 3, valid: 3, invalid: 0, duplicates: 1, unique: 2 });

    const names = m.rpc.mock.calls.map(([name]) => name);
    expect(names).toEqual(["admin_stage_giveaway_import", "admin_append_giveaway_import_records", "admin_finalize_giveaway_import"]);
    const stage = m.rpc.mock.calls[0][1];
    expect(stage).toMatchObject({ p_giveaway_id: GW, p_platform: "instagram", p_request_id: REQ, p_expected_records: 2, p_failure_reason: null });
    expect(m.rpc.mock.calls[1][1].p_records).toEqual([
      { u: "alpha", d: "Alpha", h: "https://www.instagram.com/Alpha", t: new Date(1000).toISOString() },
      { u: "beta", d: "beta", h: "https://www.instagram.com/beta", t: new Date(1000).toISOString() },
    ]);
  });

  it("accepts plain (uncompressed) JSON too", async () => {
    const res = await POST(
      request({ platform: "instagram", requestId: REQ, files: [["followers_1.json", new Blob([igFile(["gamma"])])]] }),
      ctx
    );
    expect(res.status).toBe(200);
  });

  it("a malformed file fails the WHOLE import: audit-logged, nothing staged or appended", async () => {
    const res = await POST(
      request({
        platform: "instagram",
        requestId: REQ,
        files: [
          ["followers_1.json", new Blob([igFile(["ok_user"])])],
          ["followers_2.json", new Blob(['[{"string_list_data": [ {"value": "cut'])],
        ],
      }),
      ctx
    );
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.message).toMatch(/followers_2\.json/);
    expect(body.report.fileReports.map((r: { name: string; error: string | null }) => [r.name, r.error !== null])).toEqual([
      ["followers_1.json", false],
      ["followers_2.json", true],
    ]);
    expect(m.rpc).toHaveBeenCalledTimes(1);
    expect(m.rpc.mock.calls[0][0]).toBe("admin_stage_giveaway_import");
    expect(m.rpc.mock.calls[0][1]).toMatchObject({ p_expected_records: 0, p_failure_reason: expect.stringMatching(/followers_2/) });
  });

  it("an empty export never reaches the snapshot", async () => {
    const res = await POST(request({ platform: "instagram", requestId: REQ, files: [["followers_1.json", new Blob(["[]"])]] }), ctx);
    expect(res.status).toBe(422);
    expect(m.rpc.mock.calls.map(([n]) => n)).toEqual(["admin_stage_giveaway_import"]);
    expect(m.rpc.mock.calls[0][1].p_failure_reason).toMatch(/no contiene/);
  });

  it("a gzip bomb beyond the output cap is reported as unreadable", async () => {
    const huge = gzipSync(Buffer.alloc(41 * 1024 * 1024, 32));
    const res = await POST(request({ platform: "tiktok", requestId: REQ, files: [["user_data_tiktok.json", new Blob([huge])]] }), ctx);
    expect(res.status).toBe(422);
    expect((await res.json()).message).toMatch(/dañado o supera/);
  });

  it("a retried request that already produced a preview is not staged twice", async () => {
    m.rpc.mockImplementation(async (name: string) =>
      name === "admin_stage_giveaway_import"
        ? { data: { batch_id: BATCH, status: "previewed", replayed: true }, error: null }
        : { data: null, error: null }
    );
    const res = await POST(
      request({ platform: "instagram", requestId: REQ, files: [["followers_1.json", new Blob([igFile(["a_b"])])]] }),
      ctx
    );
    expect((await res.json()).replayed).toBe(true);
    expect(m.rpc.mock.calls.map(([n]) => n)).toEqual(["admin_stage_giveaway_import"]);
  });

  it("database refusals (e.g. imports closed) come back as Spanish messages", async () => {
    m.rpc.mockImplementation(async () => ({ data: null, error: { message: "giveaway_imports_closed" } }));
    const res = await POST(
      request({ platform: "instagram", requestId: REQ, files: [["followers_1.json", new Blob([igFile(["a_b"])])]] }),
      ctx
    );
    expect(res.status).toBe(422);
    expect((await res.json()).message).toMatch(/ya cerró/);
  });
});
