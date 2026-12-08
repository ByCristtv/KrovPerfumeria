import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Admin → Clientes → Verificar correo server actions.
 *
 * Two Supabase clients are mocked:
 *   session — the admin's cookie client (auth.getUser, profiles, RPCs)
 *   service — the service-role client (auth.admin.getUserById / updateUserById)
 * The authorization tests assert the service client is never even CREATED for
 * an unauthorized caller.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

const { createClientMock, createAdminClientMock } = vi.hoisted(() => ({
  createClientMock: vi.fn(),
  createAdminClientMock: vi.fn(),
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: createClientMock }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: createAdminClientMock }));

import { confirmCustomerEmailAction, lookupAuthAccountByEmailAction } from "./actions";

const ADMIN = "22222222-2222-4222-8222-222222222222";
const TARGET = "11111111-1111-4111-8111-111111111111";
const EMAIL = "ana@correo.com";

type RpcResult = { data: unknown; error: { message: string } | null };

interface SessionConfig {
  user?: { id: string } | null;
  role?: string | null;
  rpc?: (name: string, args: any) => RpcResult;
  profiles?: Array<{ id: string; full_name: string | null; role: string }>;
}

function makeSession(cfg: SessionConfig = {}) {
  const rpc = vi.fn(async (name: string, args: any) =>
    cfg.rpc ? cfg.rpc(name, args) : { data: null, error: null }
  );
  const from = vi.fn((table: string) => {
    const b: any = {
      select: () => b,
      eq: () => b,
      single: async () => ({
        data: table === "profiles" && cfg.role != null ? { role: cfg.role } : null,
        error: null,
      }),
      in: async () => ({ data: cfg.profiles ?? [], error: null }),
      insert: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    };
    return b;
  });
  return {
    auth: { getUser: async () => ({ data: { user: cfg.user === undefined ? { id: ADMIN } : cfg.user } }) },
    from,
    rpc,
  };
}

function authUser(overrides: Record<string, unknown> = {}) {
  return {
    id: TARGET,
    aud: "authenticated",
    email: EMAIL,
    created_at: "2026-12-01T10:00:00Z",
    email_confirmed_at: undefined,
    app_metadata: { provider: "email" },
    user_metadata: { full_name: "Ana", internal: "do-not-leak" },
    identities: [{ provider: "email", identity_data: { email: EMAIL } }],
    ...overrides,
  };
}

/** Service client whose getUserById returns the queued users in order. */
function makeService(opts: {
  reads?: Array<Record<string, unknown> | null | "error">;
  update?: () => any;
} = {}) {
  const reads = [...(opts.reads ?? [authUser()])];
  let last: any = reads[reads.length - 1];
  const getUserById = vi.fn(async () => {
    const next = reads.length ? reads.shift() : last;
    last = next;
    if (next === "error") return { data: { user: null }, error: { status: 500, message: "boom" } };
    if (next === null) {
      return { data: { user: null }, error: { status: 404, code: "user_not_found", message: "User not found" } };
    }
    return { data: { user: next }, error: null };
  });
  const updateUserById = vi.fn(async () =>
    opts.update
      ? opts.update()
      : {
          data: { user: authUser({ email_confirmed_at: "2026-12-08T12:00:00Z" }) },
          error: null,
        }
  );
  return { auth: { admin: { getUserById, updateUserById } } };
}

/** Admin session whose RPCs follow the happy path unless overridden. */
function adminSession(overrides: Partial<Record<string, (args: any) => RpcResult>> = {}, extra: SessionConfig = {}) {
  return makeSession({
    role: "admin",
    profiles: [{ id: TARGET, full_name: "Ana Solano", role: "customer" }],
    ...extra,
    rpc: (name, args) => {
      if (overrides[name]) return overrides[name]!(args);
      switch (name) {
        case "admin_find_auth_users_by_email":
          return { data: [{ user_id: TARGET, unclaimed_guest_orders: 2 }], error: null };
        case "admin_begin_email_confirmation":
          return { data: 41, error: null };
        case "admin_finish_email_confirmation":
          return { data: null, error: null };
        default:
          return { data: null, error: { message: `unexpected rpc ${name}` } };
      }
    },
  });
}

function rpcNames(session: ReturnType<typeof makeSession>) {
  return session.rpc.mock.calls.map((c) => c[0]);
}

beforeEach(() => vi.clearAllMocks());

// ─────────────────────────────────────────────────────────────────────────────
describe("authorization (both actions)", () => {
  const callers: Array<[string, SessionConfig]> = [
    ["anonymous", { user: null }],
    ["customer", { user: { id: TARGET }, role: "customer" }],
    ["wholesale", { user: { id: TARGET }, role: "wholesale" }],
    ["profile-less", { user: { id: TARGET }, role: null }],
  ];

  it.each(callers)("lookup: refuses a %s caller before any privileged work", async (_l, cfg) => {
    const session = makeSession(cfg);
    createClientMock.mockResolvedValue(session);

    const res = await lookupAuthAccountByEmailAction(EMAIL);

    expect(res.ok).toBe(false);
    expect(res.message).toMatch(cfg.user === null ? /sesión/i : /permiso/i);
    expect(createAdminClientMock).not.toHaveBeenCalled();
    expect(session.rpc).not.toHaveBeenCalled();
    expect(res.data).toBeUndefined();
  });

  it.each(callers)("confirm: refuses a %s caller before any privileged work", async (_l, cfg) => {
    const session = makeSession(cfg);
    createClientMock.mockResolvedValue(session);

    const res = await confirmCustomerEmailAction(TARGET, EMAIL);

    expect(res.ok).toBe(false);
    expect(createAdminClientMock).not.toHaveBeenCalled();
    expect(session.rpc).not.toHaveBeenCalled();
  });

  it("confirm: the DB's own admin check wins over a stale role", async () => {
    const session = adminSession({
      admin_begin_email_confirmation: () => ({
        data: null,
        error: { message: "Insufficient privilege: admin only." },
      }),
    });
    const service = makeService();
    createClientMock.mockResolvedValue(session);
    createAdminClientMock.mockReturnValue(service);

    const res = await confirmCustomerEmailAction(TARGET, EMAIL);

    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/permiso/i);
    expect(service.auth.admin.updateUserById).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("lookupAuthAccountByEmailAction", () => {
  it("validates the email before touching Supabase", async () => {
    const session = adminSession();
    createClientMock.mockResolvedValue(session);

    const res = await lookupAuthAccountByEmailAction("not-an-email");

    expect(res.ok).toBe(false);
    expect(session.rpc).not.toHaveBeenCalled();
    expect(createAdminClientMock).not.toHaveBeenCalled();
  });

  it("normalizes the email it sends to the RPC", async () => {
    const session = adminSession();
    createClientMock.mockResolvedValue(session);
    createAdminClientMock.mockReturnValue(makeService());

    await lookupAuthAccountByEmailAction("  ANA@Correo.com ");

    expect(session.rpc).toHaveBeenCalledWith("admin_find_auth_users_by_email", { p_email: EMAIL });
  });

  it("reports a nonexistent account", async () => {
    const session = adminSession({
      admin_find_auth_users_by_email: () => ({ data: [], error: null }),
    });
    const service = makeService();
    createClientMock.mockResolvedValue(session);
    createAdminClientMock.mockReturnValue(service);

    const res = await lookupAuthAccountByEmailAction(EMAIL);

    expect(res.ok).toBe(true);
    expect(res.data?.accounts).toEqual([]);
    expect(res.message).toMatch(/no existe/i);
    expect(service.auth.admin.getUserById).not.toHaveBeenCalled();
  });

  it("returns an unconfirmed account as a minimal snapshot (status from the Admin API)", async () => {
    const session = adminSession();
    const service = makeService();
    createClientMock.mockResolvedValue(session);
    createAdminClientMock.mockReturnValue(service);

    const res = await lookupAuthAccountByEmailAction(EMAIL);

    expect(res.ok).toBe(true);
    expect(service.auth.admin.getUserById).toHaveBeenCalledWith(TARGET);
    const [acc] = res.data!.accounts;
    expect(acc).toMatchObject({
      id: TARGET,
      email: EMAIL,
      emailConfirmed: false,
      restriction: null,
      unclaimedGuestOrders: 2,
      profile: { fullName: "Ana Solano", role: "customer" },
    });
    expect(JSON.stringify(res)).not.toContain("do-not-leak");
    expect(JSON.stringify(res)).not.toContain("identity_data");
  });

  it("handles an Auth user whose public profile is missing", async () => {
    const session = adminSession({}, { profiles: [] });
    createClientMock.mockResolvedValue(session);
    createAdminClientMock.mockReturnValue(makeService());

    const res = await lookupAuthAccountByEmailAction(EMAIL);

    expect(res.ok).toBe(true);
    expect(res.data!.accounts[0].profile).toBeNull();
  });

  it("explains a missing migration", async () => {
    const session = adminSession({
      admin_find_auth_users_by_email: () => ({
        data: null,
        error: { message: "Could not find the function public.admin_find_auth_users_by_email(p_email)" },
      }),
    });
    createClientMock.mockResolvedValue(session);
    createAdminClientMock.mockReturnValue(makeService());

    const res = await lookupAuthAccountByEmailAction(EMAIL);

    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/migraci/i);
  });

  it("fails cleanly when Supabase Auth errors", async () => {
    const session = adminSession();
    createClientMock.mockResolvedValue(session);
    createAdminClientMock.mockReturnValue(makeService({ reads: ["error"] }));

    const res = await lookupAuthAccountByEmailAction(EMAIL);

    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/Supabase Auth/i);
  });

  it("fails cleanly when the service key is not configured", async () => {
    createClientMock.mockResolvedValue(adminSession());
    createAdminClientMock.mockImplementation(() => {
      throw new Error("SUPABASE_SERVICE_ROLE_KEY env var is missing.");
    });

    const res = await lookupAuthAccountByEmailAction(EMAIL);

    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/clave de servicio/i);
    expect(res.message).not.toMatch(/SUPABASE_SERVICE_ROLE_KEY/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("confirmCustomerEmailAction", () => {
  function setup(
    rpcOverrides: Parameters<typeof adminSession>[0] = {},
    serviceOpts: Parameters<typeof makeService>[0] = {}
  ) {
    const session = adminSession(rpcOverrides);
    const service = makeService(serviceOpts);
    createClientMock.mockResolvedValue(session);
    createAdminClientMock.mockReturnValue(service);
    return { session, service };
  }

  it.each([
    ["not-a-uuid", EMAIL],
    [{ id: TARGET }, EMAIL],
    [TARGET, "nope"],
    [TARGET, { email: EMAIL }],
  ])("rejects malformed input (%p, %p)", async (id, email) => {
    const { session, service } = setup();

    const res = await confirmCustomerEmailAction(id, email);

    expect(res.ok).toBe(false);
    expect(session.rpc).not.toHaveBeenCalled();
    expect(service.auth.admin.updateUserById).not.toHaveBeenCalled();
  });

  it("confirms an unconfirmed account — and sends ONLY email_confirm: true", async () => {
    const { session, service } = setup({}, {
      reads: [authUser(), authUser(), authUser({ email_confirmed_at: "2026-12-08T12:00:00Z" })],
    });

    const res = await confirmCustomerEmailAction(TARGET, "Ana@Correo.com");

    expect(res.ok).toBe(true);
    expect(res.data?.outcome).toBe("confirmed");
    expect(res.data?.account?.emailConfirmed).toBe(true);

    expect(service.auth.admin.updateUserById).toHaveBeenCalledTimes(1);
    expect(service.auth.admin.updateUserById).toHaveBeenCalledWith(TARGET, { email_confirm: true });

    expect(session.rpc).toHaveBeenCalledWith("admin_begin_email_confirmation", {
      p_user_id: TARGET,
      p_email: EMAIL,
    });
    expect(session.rpc).toHaveBeenCalledWith(
      "admin_finish_email_confirmation",
      expect.objectContaining({ p_log_id: 41, p_status: "succeeded" })
    );
    // The audit row is opened BEFORE the privileged write.
    const beginOrder = session.rpc.mock.invocationCallOrder[rpcNames(session).indexOf("admin_begin_email_confirmation")];
    expect(beginOrder).toBeLessThan(service.auth.admin.updateUserById.mock.invocationCallOrder[0]);
  });

  it("never writes to tables directly", async () => {
    const { session } = setup({}, {
      reads: [authUser(), authUser(), authUser({ email_confirmed_at: "2026-12-08T12:00:00Z" })],
    });

    await confirmCustomerEmailAction(TARGET, EMAIL);

    for (const call of session.from.mock.results) {
      expect(call.value.insert).not.toHaveBeenCalled();
      expect(call.value.update).not.toHaveBeenCalled();
      expect(call.value.delete).not.toHaveBeenCalled();
    }
  });

  it("does not modify an already confirmed account", async () => {
    const { session, service } = setup({}, {
      reads: [authUser({ email_confirmed_at: "2026-12-02T00:00:00Z" })],
    });

    const res = await confirmCustomerEmailAction(TARGET, EMAIL);

    expect(res.ok).toBe(false);
    expect(res.data?.outcome).toBe("already_confirmed");
    expect(res.data?.account?.emailConfirmed).toBe(true);
    expect(service.auth.admin.updateUserById).not.toHaveBeenCalled();
    expect(rpcNames(session)).not.toContain("admin_begin_email_confirmation");
  });

  it("refuses when the account no longer exists", async () => {
    const { service } = setup({}, { reads: [null] });

    const res = await confirmCustomerEmailAction(TARGET, EMAIL);

    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/ya no existe/i);
    expect(service.auth.admin.updateUserById).not.toHaveBeenCalled();
  });

  it("refuses when the account's email changed since the search", async () => {
    const { session, service } = setup({}, { reads: [authUser({ email: "otra@correo.com" })] });

    const res = await confirmCustomerEmailAction(TARGET, EMAIL);

    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/cambió/i);
    expect(session.rpc).not.toHaveBeenCalled();
    expect(service.auth.admin.updateUserById).not.toHaveBeenCalled();
  });

  it.each([
    ["banned", { banned_until: "2999-01-01T00:00:00Z" }, /suspendida/i],
    ["deleted", { deleted_at: "2026-12-05T00:00:00Z" }, /eliminada/i],
    ["anonymous", { is_anonymous: true }, /anónima/i],
  ])("refuses a %s account", async (_l, overrides, message) => {
    const { session, service } = setup({}, { reads: [authUser(overrides)] });

    const res = await confirmCustomerEmailAction(TARGET, EMAIL);

    expect(res.ok).toBe(false);
    expect(res.message).toMatch(message);
    expect(session.rpc).not.toHaveBeenCalled();
    expect(service.auth.admin.updateUserById).not.toHaveBeenCalled();
  });

  it("second admin: another confirmation in progress → nothing is modified", async () => {
    const { service } = setup({
      admin_begin_email_confirmation: () => ({
        data: null,
        error: { message: "Confirmation already in progress." },
      }),
    });

    const res = await confirmCustomerEmailAction(TARGET, EMAIL);

    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/otro administrador/i);
    expect(service.auth.admin.updateUserById).not.toHaveBeenCalled();
  });

  it("second admin: the DB says it is already confirmed → reported, not modified", async () => {
    const { service } = setup(
      {
        admin_begin_email_confirmation: () => ({
          data: null,
          error: { message: "Email already confirmed." },
        }),
      },
      { reads: [authUser(), authUser({ email_confirmed_at: "2026-12-08T11:59:00Z" })] }
    );

    const res = await confirmCustomerEmailAction(TARGET, EMAIL);

    expect(res.ok).toBe(false);
    expect(res.data?.outcome).toBe("already_confirmed");
    expect(service.auth.admin.updateUserById).not.toHaveBeenCalled();
  });

  it("customer confirmed via their link while we held the lock → audit says already_confirmed", async () => {
    const { session, service } = setup({}, {
      reads: [authUser(), authUser({ email_confirmed_at: "2026-12-08T11:59:00Z" })],
    });

    const res = await confirmCustomerEmailAction(TARGET, EMAIL);

    expect(res.data?.outcome).toBe("already_confirmed");
    expect(service.auth.admin.updateUserById).not.toHaveBeenCalled();
    expect(session.rpc).toHaveBeenCalledWith(
      "admin_finish_email_confirmation",
      expect.objectContaining({ p_status: "already_confirmed" })
    );
  });

  it("records a failure when the Admin API returns an error", async () => {
    const { session } = setup({}, {
      update: () => ({ data: { user: null }, error: { status: 500, code: "unexpected_failure", message: "db down" } }),
    });

    const res = await confirmCustomerEmailAction(TARGET, EMAIL);

    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/no pudo confirmar/i);
    expect(res.message).not.toMatch(/db down/);
    expect(session.rpc).toHaveBeenCalledWith(
      "admin_finish_email_confirmation",
      expect.objectContaining({ p_status: "failed", p_error: expect.stringContaining("db down") })
    );
  });

  it("records a failure when the Admin API throws", async () => {
    const { session } = setup({}, {
      update: () => {
        throw new Error("network");
      },
    });

    const res = await confirmCustomerEmailAction(TARGET, EMAIL);

    expect(res.ok).toBe(false);
    expect(session.rpc).toHaveBeenCalledWith(
      "admin_finish_email_confirmation",
      expect.objectContaining({ p_status: "failed" })
    );
  });

  it("still reports success (with a warning) if the audit row cannot be closed", async () => {
    setup(
      {
        admin_finish_email_confirmation: () => ({ data: null, error: { message: "Audit entry not found." } }),
      },
      { reads: [authUser(), authUser(), authUser({ email_confirmed_at: "2026-12-08T12:00:00Z" })] }
    );

    const res = await confirmCustomerEmailAction(TARGET, EMAIL);

    expect(res.ok).toBe(true);
    expect(res.message).toMatch(/auditoría/i);
  });

  it("explains a missing migration and changes nothing", async () => {
    const { service } = setup({
      admin_begin_email_confirmation: () => ({
        data: null,
        error: { message: "Could not find the function public.admin_begin_email_confirmation" },
      }),
    });

    const res = await confirmCustomerEmailAction(TARGET, EMAIL);

    expect(res.message).toMatch(/migraci/i);
    expect(service.auth.admin.updateUserById).not.toHaveBeenCalled();
  });
});
