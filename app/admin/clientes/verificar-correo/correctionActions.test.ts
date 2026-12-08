import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Admin → Clientes → Verificar correo: email correction + resend verification.
 * Same two mocked clients as actions.test.ts (session + service role); see
 * test/helpers/emailAdminDoubles.ts.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

const { createClientMock, createAdminClientMock } = vi.hoisted(() => ({
  createClientMock: vi.fn(),
  createAdminClientMock: vi.fn(),
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: createClientMock }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: createAdminClientMock }));

import {
  correctCustomerEmailAction,
  previewEmailCorrectionAction,
  resendVerificationEmailAction,
} from "./correctionActions";
import {
  TARGET,
  authUser,
  makeService,
  makeSession,
  rpcNames,
  type QueuedRead,
  type RpcResult,
  type SessionConfig,
} from "@/test/helpers/emailAdminDoubles";

const TYPO = "cliente@gmail.con";
const FIXED = "cliente@gmail.com";
const OLD_SENT = "2026-12-01T10:00:01Z";
const NEW_SENT = "2026-12-08T15:00:00Z";

const typoUser = (o: Record<string, unknown> = {}) =>
  authUser({ email: TYPO, confirmation_sent_at: OLD_SENT, ...o });
const fixedUser = (o: Record<string, unknown> = {}) =>
  authUser({ email: FIXED, confirmation_sent_at: NEW_SENT, ...o });

/** Admin session whose RPCs follow the happy path unless overridden. */
function adminSession(
  overrides: Partial<Record<string, (args: any) => RpcResult>> = {},
  extra: SessionConfig = {}
) {
  return makeSession({
    role: "admin",
    profiles: [{ id: TARGET, full_name: "Ana Solano", role: "customer" }],
    ...extra,
    rpc: (name, args) => {
      if (overrides[name]) return overrides[name]!(args);
      switch (name) {
        case "admin_find_auth_users_by_email":
          return { data: [{ user_id: TARGET, unclaimed_guest_orders: 0 }], error: null };
        case "admin_preview_email_correction":
          return {
            data: [
              {
                email_in_use: false,
                owned_orders_to_sync: 2,
                guest_orders_new_email: 1,
                guest_orders_current_email: 3,
              },
            ],
            error: null,
          };
        case "admin_begin_email_correction":
        case "admin_begin_verification_resend":
          return { data: 77, error: null };
        case "admin_finish_auth_operation":
          return { data: 2, error: null };
        case "admin_reconcile_auth_audit":
          return { data: 0, error: null };
        default:
          return { data: null, error: { message: `unexpected rpc ${name}` } };
      }
    },
  });
}

/** before, recheck, after update, after mail, reload */
const HAPPY_READS: QueuedRead[] = [typoUser(), typoUser(), fixedUser({ confirmation_sent_at: OLD_SENT }), fixedUser()];

function setup(session: ReturnType<typeof makeSession>, service = makeService({ reads: HAPPY_READS })) {
  createClientMock.mockResolvedValue(session);
  createAdminClientMock.mockReturnValue(service);
  return service;
}

function finishCalls(session: ReturnType<typeof makeSession>) {
  return session.rpc.mock.calls.filter((c) => c[0] === "admin_finish_auth_operation").map((c) => c[1]);
}

beforeEach(() => vi.clearAllMocks());

// ─────────────────────────────────────────────────────────────────────────────
describe("authorization (all three actions)", () => {
  const callers: Array<[string, SessionConfig]> = [
    ["anonymous", { user: null }],
    ["customer", { user: { id: TARGET }, role: "customer" }],
    ["wholesale", { user: { id: TARGET }, role: "wholesale" }],
    ["profile-less", { user: { id: TARGET }, role: null }],
  ];

  it.each(callers)("refuses a %s caller before any privileged work", async (_l, cfg) => {
    const session = makeSession(cfg);
    createClientMock.mockResolvedValue(session);

    for (const res of [
      await previewEmailCorrectionAction(TARGET, TYPO, FIXED),
      await correctCustomerEmailAction(TARGET, TYPO, FIXED),
      await resendVerificationEmailAction(TARGET, TYPO),
    ]) {
      expect(res.ok).toBe(false);
      expect(res.message).toMatch(cfg.user === null ? /sesión/i : /permiso/i);
      expect(res.data).toBeUndefined();
    }
    expect(createAdminClientMock).not.toHaveBeenCalled();
    expect(session.rpc).not.toHaveBeenCalled();
  });

  it("the DB's own admin check wins over a stale role", async () => {
    const session = adminSession({
      admin_begin_email_correction: () => ({ data: null, error: { message: "Insufficient privilege: admin only." } }),
    });
    const service = setup(session);

    const res = await correctCustomerEmailAction(TARGET, TYPO, FIXED);

    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/permiso/i);
    expect(service.auth.admin.updateUserById).not.toHaveBeenCalled();
    expect(service.auth.resend).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("previewEmailCorrectionAction", () => {
  it.each([
    ["a malformed id", "nope", TYPO, FIXED, /ID de cuenta/i],
    ["a malformed new email", TARGET, TYPO, "cliente@gmail", /no es válido/i],
    ["an unchanged email", TARGET, TYPO, "  CLIENTE@gmail.CON ", /igual al actual/i],
  ])("rejects %s without touching Supabase", async (_l, id, current, next, message) => {
    const session = adminSession();
    setup(session);

    const res = await previewEmailCorrectionAction(id, current, next);

    expect(res.ok).toBe(false);
    expect(res.message).toMatch(message);
    expect(session.rpc).not.toHaveBeenCalled();
    expect(createAdminClientMock).not.toHaveBeenCalled();
  });

  it("returns the comparison and counts, with normalized emails", async () => {
    const session = adminSession();
    setup(session, makeService({ reads: [typoUser()] }));

    const res = await previewEmailCorrectionAction(TARGET, TYPO, "  Cliente@Gmail.com ");

    expect(res.ok).toBe(true);
    expect(session.rpc).toHaveBeenCalledWith("admin_preview_email_correction", {
      p_user_id: TARGET,
      p_current_email: TYPO,
      p_new_email: FIXED,
    });
    expect(res.data).toEqual({
      accountId: TARGET,
      currentEmail: TYPO,
      newEmail: FIXED,
      ordersToSync: 2,
      guestOrdersNewEmail: 1,
      guestOrdersCurrentEmail: 3,
    });
  });

  it("rejects an address that belongs to another account", async () => {
    const session = adminSession({
      admin_preview_email_correction: () => ({
        data: [{ email_in_use: true, owned_orders_to_sync: 0, guest_orders_new_email: 0, guest_orders_current_email: 0 }],
        error: null,
      }),
    });
    setup(session, makeService({ reads: [typoUser()] }));

    const res = await previewEmailCorrectionAction(TARGET, TYPO, FIXED);

    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/ya existe otra cuenta/i);
  });

  it.each([
    ["already verified", typoUser({ email_confirmed_at: "2026-12-02T00:00:00Z" }), /ya está verificado/i],
    [
      "external-provider",
      typoUser({ identities: [{ provider: "google" }, { provider: "email" }] }),
      /proveedor externo/i,
    ],
    ["banned", typoUser({ banned_until: "2999-01-01T00:00:00Z" }), /suspendida/i],
  ])("refuses an %s account before the RPC", async (_l, user, message) => {
    const session = adminSession();
    setup(session, makeService({ reads: [user] }));

    const res = await previewEmailCorrectionAction(TARGET, TYPO, FIXED);

    expect(res.ok).toBe(false);
    expect(res.message).toMatch(message);
    expect(session.rpc).not.toHaveBeenCalled();
  });

  it("detects that the account changed since the search", async () => {
    const session = adminSession();
    setup(session, makeService({ reads: [typoUser({ email: "otra@correo.com" })] }));

    const res = await previewEmailCorrectionAction(TARGET, TYPO, FIXED);

    expect(res.message).toMatch(/cambió/i);
  });

  it("explains the missing migration", async () => {
    const session = adminSession({
      admin_preview_email_correction: () => ({
        data: null,
        error: { message: "Could not find the function public.admin_preview_email_correction" },
      }),
    });
    setup(session, makeService({ reads: [typoUser()] }));

    const res = await previewEmailCorrectionAction(TARGET, TYPO, FIXED);

    expect(res.message).toMatch(/20261208000200/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("correctCustomerEmailAction", () => {
  it("corrects the SAME account, sends the standard verification email and records it", async () => {
    const session = adminSession();
    const service = setup(session);

    const res = await correctCustomerEmailAction(TARGET, TYPO, FIXED);

    expect(res.ok).toBe(true);
    // The only Auth write: the address, on the same id — no email_confirm.
    expect(service.auth.admin.updateUserById).toHaveBeenCalledTimes(1);
    expect(service.auth.admin.updateUserById).toHaveBeenCalledWith(TARGET, { email: FIXED });
    // Standard signup confirmation to the corrected address.
    expect(service.auth.resend).toHaveBeenCalledWith({
      type: "signup",
      email: FIXED,
      options: { emailRedirectTo: expect.stringMatching(/\/auth\/callback$/) },
    });
    // Audit row opened BEFORE the write, closed after, with the mail status.
    expect(rpcNames(session).slice(0, 2)).toEqual(["admin_begin_email_correction", "admin_finish_auth_operation"]);
    expect(session.rpc.mock.invocationCallOrder[0]).toBeLessThan(
      service.auth.admin.updateUserById.mock.invocationCallOrder[0]
    );
    expect(finishCalls(session)).toEqual([
      { p_log_id: 77, p_status: "succeeded", p_error: undefined, p_verification_email: "sent" },
    ]);
    // No direct table writes from the app.
    for (const call of session.from.mock.results) {
      expect(call.value.insert).not.toHaveBeenCalled();
      expect(call.value.update).not.toHaveBeenCalled();
    }

    expect(res.data).toMatchObject({
      previousEmail: TYPO,
      newEmail: FIXED,
      verificationEmail: "sent",
      ordersSynced: 2,
      auditRecorded: true,
    });
    expect(res.data!.account).toMatchObject({ id: TARGET, email: FIXED, emailConfirmed: false });
    expect(res.message).toMatch(/sin verificar hasta que el cliente lo abra/i);
    expect(JSON.stringify(res)).not.toContain("do-not-leak");
  });

  it("never claims verification: a confirmed account is refused before any write", async () => {
    const session = adminSession();
    const service = setup(session, makeService({ reads: [typoUser({ email_confirmed_at: "2026-12-02T00:00:00Z" })] }));

    const res = await correctCustomerEmailAction(TARGET, TYPO, FIXED);

    expect(res.ok).toBe(false);
    expect(session.rpc).not.toHaveBeenCalled();
    expect(service.auth.admin.updateUserById).not.toHaveBeenCalled();
  });

  it.each([
    ["Email already in use.", /ya existe otra cuenta/i],
    ["Operation already in progress.", /otro administrador/i],
    ["Email already confirmed.", /ya está verificado/i],
    ["Email unchanged.", /igual al actual/i],
    ["Could not find the function public.admin_begin_email_correction", /20261208000200/],
  ])("maps the DB refusal %j and changes nothing", async (dbMessage, message) => {
    const session = adminSession({
      admin_begin_email_correction: () => ({ data: null, error: { message: dbMessage } }),
    });
    const service = setup(session);

    const res = await correctCustomerEmailAction(TARGET, TYPO, FIXED);

    expect(res.ok).toBe(false);
    expect(res.message).toMatch(message);
    expect(service.auth.admin.updateUserById).not.toHaveBeenCalled();
  });

  it("stops if the customer verified the current address while the lock was taken", async () => {
    const session = adminSession();
    const service = setup(
      session,
      makeService({ reads: [typoUser(), typoUser({ email_confirmed_at: "2026-12-08T14:59:00Z" })] })
    );

    const res = await correctCustomerEmailAction(TARGET, TYPO, FIXED);

    expect(res.ok).toBe(false);
    expect(service.auth.admin.updateUserById).not.toHaveBeenCalled();
    expect(finishCalls(session)[0]).toMatchObject({ p_status: "failed" });
  });

  it("reports a duplicate rejected by Supabase Auth and records the failure", async () => {
    const session = adminSession();
    const service = setup(
      session,
      makeService({
        reads: [typoUser(), typoUser(), typoUser()],
        update: () => ({ data: { user: null }, error: { status: 422, code: "email_exists", message: "already registered" } }),
      })
    );

    const res = await correctCustomerEmailAction(TARGET, TYPO, FIXED);

    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/ya existe otra cuenta/i);
    expect(service.auth.resend).not.toHaveBeenCalled();
    expect(finishCalls(session)).toEqual([
      expect.objectContaining({ p_status: "failed", p_error: expect.stringContaining("email_exists") }),
    ]);
  });

  it("reports any other Auth rejection without hiding that nothing changed", async () => {
    const session = adminSession();
    setup(
      session,
      makeService({
        reads: [typoUser(), typoUser(), typoUser()],
        update: () => ({ data: { user: null }, error: { status: 500, message: "Error updating user" } }),
      })
    );

    const res = await correctCustomerEmailAction(TARGET, TYPO, FIXED);

    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/rechazó/i);
    expect(res.message).toContain(TYPO);
  });

  it("treats a timed-out update that DID reach Auth as a success", async () => {
    const session = adminSession();
    const service = setup(
      session,
      makeService({
        reads: HAPPY_READS,
        update: () => {
          throw new Error("fetch failed: timeout");
        },
      })
    );

    const res = await correctCustomerEmailAction(TARGET, TYPO, FIXED);

    expect(res.ok).toBe(true);
    expect(service.auth.resend).toHaveBeenCalled();
    expect(finishCalls(session)).toEqual([expect.objectContaining({ p_status: "succeeded" })]);
  });

  it("lets the database settle it when Auth cannot be read after the update", async () => {
    let finishes = 0;
    const session = adminSession({
      admin_finish_auth_operation: (args) => {
        finishes += 1;
        // 'failed' is refused by the DB because Auth DOES have the new email.
        if (args.p_status === "failed") return { data: null, error: { message: "Email was changed." } };
        return { data: 1, error: null };
      },
    });
    setup(session, makeService({ reads: [typoUser(), typoUser(), "error", fixedUser()] }));

    const res = await correctCustomerEmailAction(TARGET, TYPO, FIXED);

    expect(res.ok).toBe(true);
    expect(finishes).toBe(2);
    expect(res.data!.ordersSynced).toBe(1);
  });

  it("reports an unknown outcome when neither Auth nor the database can be read", async () => {
    const session = adminSession({
      admin_finish_auth_operation: () => ({ data: null, error: { message: "connection reset" } }),
    });
    setup(session, makeService({ reads: [typoUser(), typoUser(), "error"] }));

    const res = await correctCustomerEmailAction(TARGET, TYPO, FIXED);

    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/no pudimos comprobar/i);
    expect(res.message).toContain(FIXED);
  });

  it("keeps the correction but reports a failed verification email (rate limit)", async () => {
    const session = adminSession();
    setup(
      session,
      makeService({
        reads: [typoUser(), typoUser(), fixedUser({ confirmation_sent_at: OLD_SENT })],
        resend: () => ({ data: {}, error: { status: 429, code: "over_email_send_rate_limit", message: "rate limit" } }),
      })
    );

    const res = await correctCustomerEmailAction(TARGET, TYPO, FIXED);

    expect(res.ok).toBe(true);
    expect(res.data).toMatchObject({ verificationEmail: "failed", newEmail: FIXED });
    expect(res.message).toMatch(/Correo corregido/);
    expect(res.message).toMatch(/Reenviar verificación/);
    expect(res.message).toMatch(/espera unos minutos/i);
    expect(finishCalls(session)).toEqual([
      expect.objectContaining({ p_status: "succeeded", p_verification_email: "failed" }),
    ]);
  });

  it("does not trust a 200 from resend when Auth recorded no email", async () => {
    const session = adminSession();
    setup(
      session,
      makeService({ reads: [typoUser(), typoUser(), fixedUser({ confirmation_sent_at: OLD_SENT })] })
    );

    const res = await correctCustomerEmailAction(TARGET, TYPO, FIXED);

    expect(res.ok).toBe(true);
    expect(res.data!.verificationEmail).toBe("failed");
  });

  it("downgrades to 'failed' when the database proves no email went out", async () => {
    const session = adminSession({
      admin_finish_auth_operation: (args) =>
        args.p_verification_email === "sent"
          ? { data: null, error: { message: "Verification email not sent." } }
          : { data: 0, error: null },
    });
    setup(session);

    const res = await correctCustomerEmailAction(TARGET, TYPO, FIXED);

    expect(res.ok).toBe(true);
    expect(res.data).toMatchObject({ verificationEmail: "failed", auditRecorded: true });
    expect(finishCalls(session).map((c) => c.p_verification_email)).toEqual(["sent", "failed"]);
  });

  it("still reports the correction when the audit row cannot be closed", async () => {
    const session = adminSession({
      admin_finish_auth_operation: () => ({ data: null, error: { message: "connection reset" } }),
    });
    setup(session);

    const res = await correctCustomerEmailAction(TARGET, TYPO, FIXED);

    expect(res.ok).toBe(true);
    expect(res.data).toMatchObject({ auditRecorded: false, ordersSynced: null, verificationEmail: "sent" });
    expect(res.message).toMatch(/auditoría/i);
    expect(finishCalls(session)).toHaveLength(2); // one retry
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe("resendVerificationEmailAction", () => {
  it("resends the standard email to the current address and records it", async () => {
    const session = adminSession();
    const service = setup(session, makeService({ reads: [fixedUser({ confirmation_sent_at: OLD_SENT }), fixedUser()] }));

    const res = await resendVerificationEmailAction(TARGET, FIXED);

    expect(res.ok).toBe(true);
    expect(service.auth.resend).toHaveBeenCalledWith(expect.objectContaining({ type: "signup", email: FIXED }));
    expect(service.auth.admin.updateUserById).not.toHaveBeenCalled();
    expect(rpcNames(session)[0]).toBe("admin_begin_verification_resend");
    expect(finishCalls(session)).toEqual([
      { p_log_id: 77, p_status: "succeeded", p_error: undefined },
    ]);
  });

  it("does nothing for an already verified account", async () => {
    const session = adminSession();
    const service = setup(session, makeService({ reads: [fixedUser({ email_confirmed_at: "2026-12-08T16:00:00Z" })] }));

    const res = await resendVerificationEmailAction(TARGET, FIXED);

    expect(res.ok).toBe(false);
    expect(res.data?.outcome).toBe("already_confirmed");
    expect(rpcNames(session)).not.toContain("admin_begin_verification_resend");
    expect(service.auth.resend).not.toHaveBeenCalled();
  });

  it("records a failed send and says so", async () => {
    const session = adminSession();
    setup(
      session,
      makeService({
        reads: [fixedUser({ confirmation_sent_at: OLD_SENT })],
        resend: () => ({ data: {}, error: { status: 500, message: "Error sending confirmation email" } }),
      })
    );

    const res = await resendVerificationEmailAction(TARGET, FIXED);

    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/no se pudo enviar/i);
    expect(finishCalls(session)).toEqual([expect.objectContaining({ p_status: "failed" })]);
  });

  it("refuses while another operation holds the account", async () => {
    const session = adminSession({
      admin_begin_verification_resend: () => ({ data: null, error: { message: "Operation already in progress." } }),
    });
    const service = setup(session, makeService({ reads: [fixedUser({ confirmation_sent_at: OLD_SENT })] }));

    const res = await resendVerificationEmailAction(TARGET, FIXED);

    expect(res.message).toMatch(/otro administrador/i);
    expect(service.auth.resend).not.toHaveBeenCalled();
  });
});
