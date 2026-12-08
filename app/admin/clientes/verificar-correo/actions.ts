"use server";

import type { PostgrestError, SupabaseClient, User } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  RESTRICTION_MESSAGES,
  canManuallyConfirm,
  isUuid,
  normalizeEmailInput,
  toAccountSnapshot,
  type AccountProfileSummary,
  type AuthAccountSnapshot,
} from "@/lib/customers/emailVerification";
import type { ActionResult } from "@/types/action";
import type { Database } from "@/types/database";

/**
 * Admin → Clientes → Verificar correo.
 *
 * Defense in depth (same layering as the other /admin/clientes actions):
 *   1. proxy.ts keeps non-admins off /admin/* before the page renders.
 *   2. Each action re-checks the session and the caller's role FIRST — a server
 *      action is reachable by a direct POST, bypassing the proxy and the UI.
 *   3. Every database call runs with the admin's own session and each RPC
 *      checks is_admin() itself (migration 20261208000100), so the audit row's
 *      actor is derived by Postgres, not by this file.
 *   4. The service-role client is created only here, on the server, and only
 *      after (2). It is used for exactly two Admin API calls — getUserById
 *      (read) and updateUserById(id, { email_confirm: true }) (the one write).
 *      Nothing derived from it is returned except the minimal snapshot built
 *      by toAccountSnapshot().
 */

type Session = SupabaseClient<Database>;
type ServiceClient = ReturnType<typeof createAdminClient>;

export interface EmailLookupResult {
  email: string;
  /** Empty when no Supabase Auth user has that email. */
  accounts: AuthAccountSnapshot[];
}

export type ConfirmOutcome = "confirmed" | "already_confirmed";

export interface ConfirmEmailResult {
  outcome: ConfirmOutcome;
  /** Fresh state of the account after the operation (null if it vanished). */
  account: AuthAccountSnapshot | null;
}

const NO_PERMISSION = "No tienes permiso para realizar esta acción.";
const SESSION_EXPIRED = "Tu sesión expiró. Vuelve a iniciar sesión.";
const MISSING_MIGRATION =
  "Falta aplicar la migración de verificación de correo (20261208000100). Ejecútala en Supabase.";
const MISSING_SERVICE_KEY =
  "El servidor no tiene configurada la clave de servicio de Supabase. Contacta al desarrollador.";
const AUTH_UNAVAILABLE = "No pudimos consultar Supabase Auth. Intenta de nuevo en unos segundos.";

// ─────────────────────────────────────────────────────────────────────────────
// Search
// ─────────────────────────────────────────────────────────────────────────────

export async function lookupAuthAccountByEmailAction(
  rawEmail: unknown
): Promise<ActionResult<EmailLookupResult>> {
  const auth = await authorizeAdmin();
  if (!auth.ok) return auth.result;

  const parsed = normalizeEmailInput(rawEmail);
  if (!parsed.ok) return { ok: false, message: parsed.message };

  const service = createServiceClientSafe();
  if (!service) return { ok: false, message: MISSING_SERVICE_KEY };

  const loaded = await loadAccountsByEmail(auth.supabase, service, parsed.email);
  if (!loaded.ok) return { ok: false, message: loaded.message };

  return {
    ok: true,
    message:
      loaded.accounts.length === 0
        ? "No existe ninguna cuenta de Supabase Auth con ese correo."
        : loaded.accounts.length === 1
          ? "Cuenta encontrada."
          : `Se encontraron ${loaded.accounts.length} cuentas con ese correo.`,
    data: { email: parsed.email, accounts: loaded.accounts },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Manual confirmation
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Confirm the email of ONE Supabase Auth account.
 *
 * `expectedEmail` is the address the admin was looking at; the account must
 * still have it (the customer may have changed it since the search). The only
 * attribute ever sent to Supabase is `email_confirm: true` — the inputs are an
 * id and an email used for matching, never fields to write.
 *
 * Sequence:
 *   read (Admin API) → refuse if confirmed/restricted/changed
 *   begin (RPC)      → audit row + per-account lock; DB refuses if confirmed
 *   re-read          → the customer may have clicked their link meanwhile
 *   updateUserById   → { email_confirm: true }
 *   finish (RPC)     → succeeded | failed | already_confirmed
 */
export async function confirmCustomerEmailAction(
  userId: unknown,
  expectedEmail: unknown
): Promise<ActionResult<ConfirmEmailResult>> {
  const auth = await authorizeAdmin();
  if (!auth.ok) return auth.result as ActionResult<ConfirmEmailResult>;
  const { supabase } = auth;

  if (!isUuid(userId)) {
    return { ok: false, message: "ID de cuenta inválido." };
  }
  const parsed = normalizeEmailInput(expectedEmail);
  if (!parsed.ok) return { ok: false, message: parsed.message };
  const email = parsed.email;

  const service = createServiceClientSafe();
  if (!service) return { ok: false, message: MISSING_SERVICE_KEY };

  // ── 1. Pre-check against Supabase Auth ───────────────────────────────────
  const before = await getAuthUser(service, userId);
  if (before.kind === "error") return { ok: false, message: AUTH_UNAVAILABLE };
  if (before.kind === "missing") {
    return { ok: false, message: "La cuenta ya no existe en Supabase Auth." };
  }
  if ((before.user.email ?? "").toLowerCase() !== email) {
    return {
      ok: false,
      message: "El correo de esta cuenta cambió desde tu búsqueda. Vuelve a buscarla.",
    };
  }
  if (before.user.email_confirmed_at) {
    return alreadyConfirmed(supabase, service, email, userId);
  }
  const snapshot = toAccountSnapshot(before.user, { profile: null, unclaimedGuestOrders: 0 });
  if (!canManuallyConfirm(snapshot)) {
    return {
      ok: false,
      message: snapshot.restriction
        ? RESTRICTION_MESSAGES[snapshot.restriction]
        : "Esta cuenta no se puede confirmar manualmente.",
    };
  }

  // ── 2. Audit row + lock (admin's own session; the RPC checks is_admin) ───
  const { data: logId, error: beginError } = await supabase.rpc(
    "admin_begin_email_confirmation",
    { p_user_id: userId, p_email: email }
  );
  if (beginError || typeof logId !== "number") {
    const msg = beginError?.message ?? "";
    if (/Email already confirmed/i.test(msg)) {
      return alreadyConfirmed(supabase, service, email, userId);
    }
    return { ok: false, message: beginErrorMessage(beginError) };
  }

  // ── 3. Re-read under the lock ────────────────────────────────────────────
  const recheck = await getAuthUser(service, userId);
  if (recheck.kind !== "found") {
    await finishAudit(supabase, logId, "failed", "Account unreadable after lock.");
    return {
      ok: false,
      message: recheck.kind === "missing" ? "La cuenta ya no existe en Supabase Auth." : AUTH_UNAVAILABLE,
    };
  }
  if (recheck.user.email_confirmed_at) {
    await finishAudit(supabase, logId, "already_confirmed");
    return alreadyConfirmed(supabase, service, email, userId);
  }

  // ── 4. The one privileged write ──────────────────────────────────────────
  let updated: User | null = null;
  let updateError: string | null = null;
  try {
    const { data, error } = await service.auth.admin.updateUserById(userId, {
      email_confirm: true,
    });
    if (error) updateError = `${error.status ?? ""} ${error.code ?? ""} ${error.message}`.trim();
    else updated = data.user;
  } catch (err) {
    updateError = err instanceof Error ? err.message : String(err);
  }

  if (updateError || !updated?.email_confirmed_at) {
    const reason = updateError ?? "Admin API returned no confirmation timestamp.";
    console.error("[admin/verificar-correo] updateUserById failed", { userId, reason });
    await finishAudit(supabase, logId, "failed", reason);
    return {
      ok: false,
      message: "Supabase Auth no pudo confirmar el correo. No se hizo ningún cambio; intenta de nuevo.",
    };
  }

  // ── 5. Close the audit row ───────────────────────────────────────────────
  const audited = await finishAudit(supabase, logId, "succeeded");

  const refreshed = await loadAccountsByEmail(supabase, service, email);
  const account = refreshed.ok ? (refreshed.accounts.find((a) => a.id === userId) ?? null) : null;

  return {
    ok: true,
    message: audited
      ? "Correo confirmado. El cliente ya puede iniciar sesión con su contraseña."
      : "Correo confirmado, pero no se pudo cerrar el registro de auditoría. Avísale al desarrollador.",
    data: { outcome: "confirmed", account },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

type AuthorizeResult =
  | { ok: true; supabase: Session; adminId: string }
  | { ok: false; result: ActionResult<never> };

/** Session + role check shared by both actions. Runs before anything else. */
async function authorizeAdmin(): Promise<AuthorizeResult> {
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

function createServiceClientSafe(): ServiceClient | null {
  try {
    return createAdminClient();
  } catch (err) {
    console.error("[admin/verificar-correo] service client unavailable", err);
    return null;
  }
}

type AuthUserRead =
  | { kind: "found"; user: User }
  | { kind: "missing" }
  | { kind: "error" };

async function getAuthUser(service: ServiceClient, userId: string): Promise<AuthUserRead> {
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

type LoadResult = { ok: true; accounts: AuthAccountSnapshot[] } | { ok: false; message: string };

/**
 * Resolve an email to Supabase Auth accounts: ids from the admin-gated RPC,
 * status from the Admin API (the source of truth), profile from public.profiles
 * read with the admin's session (RLS lets admins read every profile).
 */
async function loadAccountsByEmail(
  supabase: Session,
  service: ServiceClient,
  email: string
): Promise<LoadResult> {
  const { data: rows, error } = await supabase.rpc("admin_find_auth_users_by_email", {
    p_email: email,
  });
  if (error) return { ok: false, message: rpcErrorMessage(error) };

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

  const accounts: AuthAccountSnapshot[] = [];
  reads.forEach((read, i) => {
    // "missing" = deleted between the RPC and the read: simply not listed.
    if (read.kind !== "found") return;
    accounts.push(
      toAccountSnapshot(read.user, {
        profile: profileById.get(read.user.id) ?? null,
        unclaimedGuestOrders: matches[i].unclaimed_guest_orders,
      })
    );
  });
  return { ok: true, accounts };
}

async function alreadyConfirmed(
  supabase: Session,
  service: ServiceClient,
  email: string,
  userId: string
): Promise<ActionResult<ConfirmEmailResult>> {
  const refreshed = await loadAccountsByEmail(supabase, service, email);
  return {
    ok: false,
    message: "Este correo ya estaba confirmado. No se hizo ningún cambio.",
    data: {
      outcome: "already_confirmed",
      account: refreshed.ok ? (refreshed.accounts.find((a) => a.id === userId) ?? null) : null,
    },
  };
}

/** Records the outcome. Returns false (and logs) if the row could not be closed. */
async function finishAudit(
  supabase: Session,
  logId: number,
  status: "succeeded" | "failed" | "already_confirmed",
  error?: string
): Promise<boolean> {
  const { error: rpcError } = await supabase.rpc("admin_finish_email_confirmation", {
    p_log_id: logId,
    p_status: status,
    p_error: error?.slice(0, 500),
  });
  if (rpcError) {
    console.error("[admin/verificar-correo] could not close audit row", {
      logId,
      status,
      error: rpcError.message,
    });
    return false;
  }
  return true;
}

function isMissingFunction(msg: string): boolean {
  return /Could not find the function|function .* does not exist|PGRST202/i.test(msg);
}

/** Messages raised by migration 20261208000100 — change both together. */
function beginErrorMessage(error: PostgrestError | null): string {
  const msg = error?.message ?? "";
  if (/Insufficient privilege/i.test(msg)) return NO_PERMISSION;
  if (isMissingFunction(msg)) return MISSING_MIGRATION;
  if (/already in progress/i.test(msg)) {
    return "Otro administrador está confirmando esta cuenta en este momento. Espera unos segundos y vuelve a buscarla.";
  }
  if (/Account not found/i.test(msg)) {
    return "La cuenta cambió o ya no existe. Vuelve a buscarla.";
  }
  console.error("[admin/verificar-correo] begin RPC failed", error);
  return "No pudimos registrar la operación. No se hizo ningún cambio.";
}

function rpcErrorMessage(error: PostgrestError): string {
  const msg = error.message ?? "";
  if (/Insufficient privilege/i.test(msg)) return NO_PERMISSION;
  if (isMissingFunction(msg)) return MISSING_MIGRATION;
  if (/Invalid email/i.test(msg)) return "El correo electrónico no es válido.";
  console.error("[admin/verificar-correo] lookup RPC failed", error);
  return "No pudimos buscar la cuenta. Intenta de nuevo.";
}
