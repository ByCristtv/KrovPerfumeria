import { vi } from "vitest";

/**
 * Supabase test doubles for Admin → Clientes → Verificar correo
 * (app/admin/clientes/verificar-correo/*.test.ts).
 *
 *   session — the admin's cookie client: auth.getUser, profiles / audit-log
 *             reads (thenable query builder), RPCs
 *   service — the service-role client: auth.admin.getUserById /
 *             updateUserById, auth.resend
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

export const ADMIN = "22222222-2222-4222-8222-222222222222";
export const TARGET = "11111111-1111-4111-8111-111111111111";
export const EMAIL = "ana@correo.com";

export type RpcResult = { data: unknown; error: { message: string } | null };

export interface SessionConfig {
  user?: { id: string } | null;
  role?: string | null;
  rpc?: (name: string, args: any) => RpcResult;
  profiles?: Array<{ id: string; full_name: string | null; role: string }>;
  /** Rows returned by reads of admin_auth_audit_log (correction history). */
  auditRows?: Array<Record<string, unknown>> | (() => Array<Record<string, unknown>>);
}

export function makeSession(cfg: SessionConfig = {}) {
  const rpc = vi.fn(async (name: string, args: any) =>
    cfg.rpc ? cfg.rpc(name, args) : { data: null, error: null }
  );
  const from = vi.fn((table: string) => {
    const result = () => {
      if (table === "profiles") return { data: cfg.profiles ?? [], error: null };
      if (table === "admin_auth_audit_log") {
        const rows = typeof cfg.auditRows === "function" ? cfg.auditRows() : (cfg.auditRows ?? []);
        return { data: rows, error: null };
      }
      return { data: [], error: null };
    };
    const b: any = {
      select: () => b,
      eq: () => b,
      in: () => b,
      order: () => b,
      limit: () => b,
      single: async () => ({
        data: table === "profiles" && cfg.role != null ? { role: cfg.role } : null,
        error: null,
      }),
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
        Promise.resolve(result()).then(resolve, reject),
      insert: vi.fn(),
      update: vi.fn(),
      upsert: vi.fn(),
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

export function authUser(overrides: Record<string, unknown> = {}) {
  return {
    id: TARGET,
    aud: "authenticated",
    email: EMAIL,
    created_at: "2026-12-01T10:00:00Z",
    email_confirmed_at: undefined,
    confirmation_sent_at: "2026-12-01T10:00:01Z",
    app_metadata: { provider: "email" },
    user_metadata: { full_name: "Ana", internal: "do-not-leak" },
    identities: [{ provider: "email", identity_data: { email: EMAIL } }],
    ...overrides,
  };
}

export type QueuedRead = Record<string, unknown> | null | "error";

/** Service client whose getUserById returns the queued users in order (the last one repeats). */
export function makeService(opts: {
  reads?: QueuedRead[];
  update?: () => any;
  resend?: () => any;
} = {}) {
  const reads = [...(opts.reads ?? [authUser()])];
  let last: QueuedRead = reads[reads.length - 1];
  const getUserById = vi.fn(async () => {
    const next = reads.length ? reads.shift()! : last;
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
  const resend = vi.fn(async () =>
    opts.resend ? opts.resend() : { data: { user: null, session: null }, error: null }
  );
  return { auth: { admin: { getUserById, updateUserById }, resend } };
}

export function rpcNames(session: ReturnType<typeof makeSession>) {
  return session.rpc.mock.calls.map((c) => c[0]);
}
