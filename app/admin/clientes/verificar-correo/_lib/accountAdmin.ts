import type { PostgrestError, SupabaseClient, User } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  isUuid,
  toAccountSnapshot,
  toCorrectionRecord,
  type AccountProfileSummary,
  type AuthAccountSnapshot,
  type EmailCorrectionRecord,
} from "@/lib/customers/emailVerification";
import type { ActionResult } from "@/types/action";
import type { Database } from "@/types/database";

/**
 * Server-only plumbing shared by the two action modules of
 * Admin → Clientes → Verificar correo (../actions.ts: search + manual
 * confirmation; ../correctionActions.ts: email correction + resend).
 *
 * NOT a "use server" module on purpose: nothing here may be callable from the
 * browser. It is imported only by those two server-action files. It creates
 * the service-role client (lib/supabase/admin.ts), so it must never be
 * imported from a client component.
 */

export type Session = SupabaseClient<Database>;
export type ServiceClient = ReturnType<typeof createAdminClient>;

export const NO_PERMISSION = "No tienes permiso para realizar esta acción.";
export const SESSION_EXPIRED = "Tu sesión expiró. Vuelve a iniciar sesión.";
export const MISSING_MIGRATION =
  "Falta aplicar la migración de verificación de correo (20261208000100). Ejecútala en Supabase.";
export const MISSING_CORRECTION_MIGRATION =
  "Falta aplicar la migración de corrección de correo (20261208000200). Ejecútala en Supabase.";
export const MISSING_SERVICE_KEY =
  "El servidor no tiene configurada la clave de servicio de Supabase. Contacta al desarrollador.";
export const AUTH_UNAVAILABLE = "No pudimos consultar Supabase Auth. Intenta de nuevo en unos segundos.";
export const ACCOUNT_GONE = "La cuenta ya no existe en Supabase Auth.";
export const ACCOUNT_CHANGED = "El correo de esta cuenta cambió desde tu búsqueda. Vuelve a buscarla.";
export const OPERATION_IN_PROGRESS =
  "Otro administrador está modificando esta cuenta en este momento. Espera unos segundos y vuelve a buscarla.";

/** Stale-lease window — must match the 2 minutes in migration 20261208000200. */
const LEASE_MS = 2 * 60 * 1000;

// ─────────────────────────────────────────────────────────────────────────────
// Authorization
// ─────────────────────────────────────────────────────────────────────────────

export type AuthorizeResult =
  | { ok: true; supabase: Session; adminId: string }
  | { ok: false; result: ActionResult<never> };

/**
 * Session + role check every action runs FIRST — a server action is reachable
 * by a direct POST, bypassing proxy.ts and the UI. The database re-checks
 * is_admin() inside every RPC as well.
 */
export async function authorizeAdmin(): Promise<AuthorizeResult> {
  const supabase = (await createClient()) as Session;

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return { ok: false, result: { ok: false, message: SESSION_EXPIRED } };
  }

  const { data: caller } = await supabase
    .from("profiles")
    .select("role")
    .eq("id", user.id)
    .single();
  if (caller?.role !== "admin") {
    return { ok: false, result: { ok: false, message: NO_PERMISSION } };
  }

  return { ok: true, supabase, adminId: user.id };
}

/** The service-role client, or null (logged) when the key is not configured. */
export function createServiceClientSafe(): ServiceClient | null {
  try {
    return createAdminClient();
  } catch (err) {
    console.error("[admin/verificar-correo] service client unavailable", err);
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Supabase Auth reads
// ─────────────────────────────────────────────────────────────────────────────

export type AuthUserRead =
  | { kind: "found"; user: User }
  | { kind: "missing" }
  | { kind: "error" };

export async function getAuthUser(service: ServiceClient, userId: string): Promise<AuthUserRead> {
  try {
    const { data, error } = await service.auth.admin.getUserById(userId);
    if (error) {
      if (error.status === 404 || error.code === "user_not_found") return { kind: "missing" };
      console.error("[admin/verificar-correo] getUserById failed", { userId, error: error.message });
      return { kind: "error" };
    }
    return data.user ? { kind: "found", user: data.user } : { kind: "missing" };
  } catch (err) {
    console.error("[admin/verificar-correo] getUserById threw", err);
    return { kind: "error" };
  }
}

export function sameEmail(a: string | null | undefined, b: string | null | undefined): boolean {
  return (a ?? "").trim().toLowerCase() === (b ?? "").trim().toLowerCase();
}

/** Did Supabase record a confirmation email after `before`? */
export function confirmationSentSince(
  before: string | null | undefined,
  after: string | null | undefined
): boolean {
  if (!after) return false;
  const a = Date.parse(after);
  if (Number.isNaN(a)) return false;
  if (!before) return true;
  const b = Date.parse(before);
  return Number.isNaN(b) || a > b;
}

/** Compact, log-safe description of an Auth/PostgREST error. */
export function describeError(err: unknown): string {
  if (err && typeof err === "object") {
    const e = err as { status?: unknown; code?: unknown; message?: unknown };
    return [e.status, e.code, e.message]
      .filter((v) => v !== undefined && v !== null && v !== "")
      .join(" ")
      .slice(0, 500);
  }
  return String(err).slice(0, 500);
}

// ─────────────────────────────────────────────────────────────────────────────
// Account loading
// ─────────────────────────────────────────────────────────────────────────────

export type LoadResult = { ok: true; accounts: AuthAccountSnapshot[] } | { ok: false; message: string };

/**
 * Resolve an email to Supabase Auth accounts: ids from the admin-gated RPC,
 * status from the Admin API (the source of truth), profile from public.profiles
 * and the latest correction from the audit log, both read with the admin's
 * session (RLS lets admins read them).
 */
export async function loadAccountsByEmail(
  supabase: Session,
  service: ServiceClient,
  email: string
): Promise<LoadResult> {
  const { data: rows, error } = await supabase.rpc("admin_find_auth_users_by_email", {
    p_email: email,
  });
  if (error) return { ok: false, message: lookupErrorMessage(error) };

  const matches = (rows ?? []).filter((r) => isUuid(r.user_id));
  if (matches.length === 0) return { ok: true, accounts: [] };

  const ids = matches.map((r) => r.user_id);
  const reads = await Promise.all(ids.map((id) => getAuthUser(service, id)));
  if (reads.some((r) => r.kind === "error")) return { ok: false, message: AUTH_UNAVAILABLE };

  const { data: profiles, error: profileError } = await supabase
    .from("profiles")
    .select("id, full_name, role")
    .in("id", ids);
  if (profileError) {
    console.error("[admin/verificar-correo] profiles read failed", profileError);
    return { ok: false, message: "No pudimos leer los perfiles de los clientes." };
  }
  const profileById = new Map<string, AccountProfileSummary>(
    (profiles ?? []).map((p) => [p.id, { fullName: p.full_name ?? null, role: p.role }])
  );

  const corrections = await loadLastCorrections(supabase, ids);

  const accounts: AuthAccountSnapshot[] = [];
  reads.forEach((read, i) => {
    // "missing" = deleted between the RPC and the read: simply not listed.
    if (read.kind !== "found") return;
    accounts.push(
      toAccountSnapshot(read.user, {
        profile: profileById.get(read.user.id) ?? null,
        unclaimedGuestOrders: matches[i].unclaimed_guest_orders,
        lastCorrection: corrections.get(read.user.id) ?? null,
      })
    );
  });
  return { ok: true, accounts };
}

/** Fresh snapshot of one account, found through its current email. */
export async function reloadAccount(
  supabase: Session,
  service: ServiceClient,
  email: string,
  userId: string
): Promise<AuthAccountSnapshot | null> {
  const refreshed = await loadAccountsByEmail(supabase, service, email);
  return refreshed.ok ? (refreshed.accounts.find((a) => a.id === userId) ?? null) : null;
}

/**
 * Latest 'email.correct' audit row per account. Abandoned leases (> 2 min)
 * are reconciled first, so a correction whose server died after changing
 * Auth is completed (orders synced) as soon as an admin looks at the account.
 * Best effort: without migration 20261208000200 this simply returns nothing.
 */
async function loadLastCorrections(
  supabase: Session,
  ids: string[]
): Promise<Map<string, EmailCorrectionRecord>> {
  const read = async () => {
    const { data, error } = await supabase
      .from("admin_auth_audit_log")
      .select("target_user_id, target_email, new_email, status, verification_email, created_at, completed_at, error")
      .in("target_user_id", ids)
      .eq("action", "email.correct")
      .order("created_at", { ascending: false })
      .limit(50);
    if (error) {
      console.warn("[admin/verificar-correo] correction history unavailable", error.message);
      return new Map<string, EmailCorrectionRecord>();
    }
    const byUser = new Map<string, EmailCorrectionRecord>();
    for (const row of (data ?? []) as Array<Record<string, unknown>>) {
      const userId = row.target_user_id;
      if (typeof userId !== "string" || byUser.has(userId)) continue;
      const record = toCorrectionRecord(row);
      if (record) byUser.set(userId, record);
    }
    return byUser;
  };

  try {
    const first = await read();
    const stale = [...first.entries()]
      .filter(([, c]) => c.status === "pending" && Date.now() - Date.parse(c.createdAt) > LEASE_MS)
      .map(([userId]) => userId);
    if (stale.length === 0) return first;

    await Promise.all(
      stale.map(async (userId) => {
        const { error } = await supabase.rpc("admin_reconcile_auth_audit", { p_user_id: userId });
        if (error) console.warn("[admin/verificar-correo] reconcile failed", { userId, error: error.message });
      })
    );
    return await read();
  } catch (err) {
    console.warn("[admin/verificar-correo] correction history threw", err);
    return new Map();
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Error mapping — messages raised by migrations 20261208000100/200; change
// both sides together.
// ─────────────────────────────────────────────────────────────────────────────

export function isMissingFunction(msg: string): boolean {
  return /Could not find the function|function .* does not exist|PGRST202/i.test(msg);
}

function lookupErrorMessage(error: PostgrestError): string {
  const msg = error.message ?? "";
  if (/Insufficient privilege/i.test(msg)) return NO_PERMISSION;
  if (isMissingFunction(msg)) return MISSING_MIGRATION;
  if (/Invalid email/i.test(msg)) return "El correo electrónico no es válido.";
  console.error("[admin/verificar-correo] lookup RPC failed", error);
  return "No pudimos buscar la cuenta. Intenta de nuevo.";
}

/**
 * Begin/preview RPC errors shared by every operation. Returns null for an
 * error the caller must handle itself (e.g. "Email already confirmed").
 */
export function operationErrorMessage(
  error: PostgrestError | null,
  missingMigrationMessage: string
): string {
  const msg = error?.message ?? "";
  if (/Insufficient privilege/i.test(msg)) return NO_PERMISSION;
  if (isMissingFunction(msg)) return missingMigrationMessage;
  if (/already in progress/i.test(msg)) return OPERATION_IN_PROGRESS;
  if (/Email already in use/i.test(msg)) return "Ya existe otra cuenta con ese correo. No se puede usar.";
  if (/Email unchanged/i.test(msg)) return "El correo nuevo es igual al actual.";
  if (/Invalid email/i.test(msg)) return "El correo electrónico no es válido.";
  if (/Account not found/i.test(msg)) return "La cuenta cambió o ya no existe. Vuelve a buscarla.";
  console.error("[admin/verificar-correo] operation RPC failed", error);
  return "No pudimos registrar la operación. No se hizo ningún cambio.";
}
