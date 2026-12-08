"use server";

import type { User } from "@supabase/supabase-js";
import {
  RESTRICTION_MESSAGES,
  canManuallyConfirm,
  isUuid,
  normalizeEmailInput,
  toAccountSnapshot,
  type AuthAccountSnapshot,
} from "@/lib/customers/emailVerification";
import type { ActionResult } from "@/types/action";
import {
  ACCOUNT_CHANGED,
  ACCOUNT_GONE,
  AUTH_UNAVAILABLE,
  MISSING_MIGRATION,
  MISSING_SERVICE_KEY,
  authorizeAdmin,
  createServiceClientSafe,
  getAuthUser,
  loadAccountsByEmail,
  operationErrorMessage,
  reloadAccount,
  type ServiceClient,
  type Session,
} from "./_lib/accountAdmin";

/**
 * Admin → Clientes → Verificar correo: search + manual confirmation.
 * (Email correction and "resend verification" live in ./correctionActions.ts.)
 *
 * Defense in depth (same layering as the other /admin/clientes actions):
 *   1. proxy.ts keeps non-admins off /admin/* before the page renders.
 *   2. Each action re-checks the session and the caller's role FIRST — a server
 *      action is reachable by a direct POST, bypassing the proxy and the UI.
 *   3. Every database call runs with the admin's own session and each RPC
 *      checks is_admin() itself (migrations 20261208000100/200), so the audit
 *      row's actor is derived by Postgres, not by this file.
 *   4. The service-role client is created only on the server, and only after
 *      (2). Here it is used for exactly two Admin API calls — getUserById
 *      (read) and updateUserById(id, { email_confirm: true }) (the one write).
 *      Nothing derived from it is returned except the minimal snapshot built
 *      by toAccountSnapshot().
 */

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
    return { ok: false, message: ACCOUNT_GONE };
  }
  if ((before.user.email ?? "").toLowerCase() !== email) {
    return { ok: false, message: ACCOUNT_CHANGED };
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
    return { ok: false, message: operationErrorMessage(beginError, MISSING_MIGRATION) };
  }

  // ── 3. Re-read under the lock ────────────────────────────────────────────
  const recheck = await getAuthUser(service, userId);
  if (recheck.kind !== "found") {
    await finishAudit(supabase, logId, "failed", "Account unreadable after lock.");
    return {
      ok: false,
      message: recheck.kind === "missing" ? ACCOUNT_GONE : AUTH_UNAVAILABLE,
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

  const account = await reloadAccount(supabase, service, email, userId);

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

async function alreadyConfirmed(
  supabase: Session,
  service: ServiceClient,
  email: string,
  userId: string
): Promise<ActionResult<ConfirmEmailResult>> {
  return {
    ok: false,
    message: "Este correo ya estaba confirmado. No se hizo ningún cambio.",
    data: {
      outcome: "already_confirmed",
      account: await reloadAccount(supabase, service, email, userId),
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
