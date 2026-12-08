"use server";

import type { PostgrestError, User } from "@supabase/supabase-js";
import {
  correctionBlockReason,
  isUuid,
  normalizeEmailInput,
  toAccountSnapshot,
  type AuthAccountSnapshot,
} from "@/lib/customers/emailVerification";
import { getAppBaseUrl } from "@/lib/email/env";
import type { ActionResult } from "@/types/action";
import {
  ACCOUNT_CHANGED,
  ACCOUNT_GONE,
  AUTH_UNAVAILABLE,
  MISSING_CORRECTION_MIGRATION,
  MISSING_SERVICE_KEY,
  authorizeAdmin,
  confirmationSentSince,
  createServiceClientSafe,
  describeError,
  getAuthUser,
  operationErrorMessage,
  reloadAccount,
  sameEmail,
  type ServiceClient,
  type Session,
} from "./_lib/accountAdmin";

/**
 * Admin → Clientes → Verificar correo: CORRECT a mistyped address
 * (cliente@gmail.con → cliente@gmail.com) and resend the verification link.
 *
 * Identity is preserved by construction: the only write is
 * auth.admin.updateUserById(<same id>, { email }) — no user is created, and
 * every customer record (profile, orders, XP, coupons, addresses, friends)
 * hangs off that unchanged UUID.
 *
 * Verification is NOT implied: `email_confirm` is never sent, corrections are
 * refused on confirmed accounts (Supabase would carry the confirmation over to
 * the new address), and the standard signup-confirmation email is sent to the
 * corrected address so the customer proves ownership the normal way.
 *
 * Authorization is the same layering as ./actions.ts (shared helpers in
 * ./_lib/accountAdmin.ts): role re-checked first, RPCs re-check is_admin(),
 * service-role client created only after that, on the server.
 */

export interface CorrectionPreview {
  accountId: string;
  currentEmail: string;
  newEmail: string;
  /** The account's own orders whose contact email will follow the change. */
  ordersToSync: number;
  /** Guest orders placed with the NEW address — attached once it is verified. */
  guestOrdersNewEmail: number;
  /** Guest orders placed with the OLD address — stay unlinked. */
  guestOrdersCurrentEmail: number;
}

export interface CorrectEmailResult {
  previousEmail: string;
  newEmail: string;
  /** Did the verification email to the new address go out? */
  verificationEmail: "sent" | "failed";
  /** Order contact emails rewritten; null when the audit row could not be closed. */
  ordersSynced: number | null;
  /** False when the outcome could not be written to the audit log (yet). */
  auditRecorded: boolean;
  /** Fresh state of the account (null if it could not be re-read). */
  account: AuthAccountSnapshot | null;
}

export interface ResendVerificationResult {
  outcome: "sent" | "already_confirmed";
  account: AuthAccountSnapshot | null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Preview (read-only)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Validates a proposed correction and returns what the admin must see before
 * confirming it. Changes nothing.
 */
export async function previewEmailCorrectionAction(
  userId: unknown,
  currentEmail: unknown,
  newEmail: unknown
): Promise<ActionResult<CorrectionPreview>> {
  const auth = await authorizeAdmin();
  if (!auth.ok) return auth.result;
  const { supabase } = auth;

  const input = parseCorrectionInput(userId, currentEmail, newEmail);
  if (!input.ok) return { ok: false, message: input.message };

  const service = createServiceClientSafe();
  if (!service) return { ok: false, message: MISSING_SERVICE_KEY };

  const check = await checkCorrectable(service, input.userId, input.current, input.next);
  if (!check.ok) return { ok: false, message: check.message };

  const { data, error } = await supabase.rpc("admin_preview_email_correction", {
    p_user_id: input.userId,
    p_current_email: input.current,
    p_new_email: input.next,
  });
  const row = Array.isArray(data) ? data[0] : null;
  if (error || !row) {
    return { ok: false, message: operationErrorMessage(error, MISSING_CORRECTION_MIGRATION) };
  }
  if (row.email_in_use) {
    return {
      ok: false,
      message: `Ya existe otra cuenta con ${input.next}. No se puede usar: cada correo pertenece a una sola cuenta.`,
    };
  }

  return {
    ok: true,
    message: "Revisa el cambio antes de aplicarlo.",
    data: {
      accountId: input.userId,
      currentEmail: input.current,
      newEmail: input.next,
      ordersToSync: count(row.owned_orders_to_sync),
      guestOrdersNewEmail: count(row.guest_orders_new_email),
      guestOrdersCurrentEmail: count(row.guest_orders_current_email),
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Correction
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Sequence:
 *   read (Admin API)   → refuse if gone/changed/confirmed/external/restricted
 *   begin (RPC)        → audit row + per-account lock; DB re-checks every
 *                        rule (confirmed, taken, unchanged)
 *   re-read            → nothing changed while the lock was taken
 *   updateUserById     → { email: new }  (nothing else)
 *   read back          → did Auth really take the new address?
 *   resend (signup)    → standard verification email to the new address
 *   finish (RPC)       → records outcome + mail status, syncs order emails
 *
 * A failure after the Auth change is never reported as a plain failure: the
 * result says the address WAS corrected and what is still pending.
 */
export async function correctCustomerEmailAction(
  userId: unknown,
  currentEmail: unknown,
  newEmail: unknown
): Promise<ActionResult<CorrectEmailResult>> {
  const auth = await authorizeAdmin();
  if (!auth.ok) return auth.result as ActionResult<CorrectEmailResult>;
  const { supabase } = auth;

  const input = parseCorrectionInput(userId, currentEmail, newEmail);
  if (!input.ok) return { ok: false, message: input.message };
  const { current, next } = input;
  const id = input.userId;

  const service = createServiceClientSafe();
  if (!service) return { ok: false, message: MISSING_SERVICE_KEY };

  // ── 1. Pre-check against Supabase Auth ───────────────────────────────────
  const check = await checkCorrectable(service, id, current, next);
  if (!check.ok) return { ok: false, message: check.message };
  const priorSentAt = check.user.confirmation_sent_at ?? null;

  // ── 2. Audit row + lock ──────────────────────────────────────────────────
  const { data: logId, error: beginError } = await supabase.rpc("admin_begin_email_correction", {
    p_user_id: id,
    p_current_email: current,
    p_new_email: next,
  });
  if (beginError || typeof logId !== "number") {
    return { ok: false, message: beginMessage(beginError) };
  }

  // ── 3. Re-read under the lock ────────────────────────────────────────────
  const recheck = await getAuthUser(service, id);
  const lockRefusal =
    recheck.kind === "missing"
      ? ACCOUNT_GONE
      : recheck.kind === "error"
        ? AUTH_UNAVAILABLE
        : !sameEmail(recheck.user.email, current)
          ? ACCOUNT_CHANGED
          : recheck.user.email_confirmed_at
            ? "El cliente acaba de verificar su correo actual. Ya no hace falta corregirlo."
            : null;
  if (lockRefusal) {
    await finishCorrection(supabase, logId, "failed", "Account changed before the update.", null);
    return { ok: false, message: lockRefusal };
  }

  // ── 4. The privileged write: only the address ────────────────────────────
  let updateError: string | null = null;
  let updateErrorCode: string | null = null;
  try {
    const { error } = await service.auth.admin.updateUserById(id, { email: next });
    if (error) {
      updateError = describeError(error);
      updateErrorCode = error.code ?? null;
    }
  } catch (err) {
    updateError = describeError(err instanceof Error ? err.message : err);
  }

  // ── 5. Did Auth take it? (a timeout may still have applied the change) ───
  const after = await getAuthUser(service, id);
  let changed = after.kind === "found" && sameEmail(after.user.email, next);

  if (!changed) {
    const reason = updateError ?? "Supabase Auth did not report the new email.";
    console.error("[admin/verificar-correo] email correction failed", { userId: id, reason });
    const closed = await finishCorrection(supabase, logId, "failed", reason, null);
    // The DB refuses 'failed' when Auth DOES have the new address (our read
    // failed but the update went through): then it is a success after all.
    if (closed.kind === "changed") {
      changed = true;
    } else if (after.kind === "error" && closed.kind === "error") {
      // Neither Auth nor the database could be read: the outcome is unknown.
      return {
        ok: false,
        message: `No pudimos comprobar si el cambio se aplicó. Busca la cuenta por ${current} y por ${next} antes de intentarlo de nuevo.`,
      };
    } else {
      const duplicate =
        updateErrorCode === "email_exists" || /already (been )?registered|duplicate/i.test(updateError ?? "");
      return {
        ok: false,
        message: duplicate
          ? `Ya existe otra cuenta con ${next}. No se hizo ningún cambio.`
          : `Supabase Auth rechazó el cambio. El correo sigue siendo ${current}; no se hizo ningún cambio.`,
      };
    }
  }

  // ── 6. Verification email to the corrected address ───────────────────────
  const mail = await sendVerificationEmail(service, next);
  const afterMail = await getAuthUser(service, id);
  const sentAt = afterMail.kind === "found" ? afterMail.user.confirmation_sent_at : null;
  let verificationEmail: "sent" | "failed" =
    mail.ok && (afterMail.kind !== "found" || confirmationSentSince(priorSentAt, sentAt)) ? "sent" : "failed";
  let mailReason = mail.ok
    ? verificationEmail === "failed"
      ? "Supabase Auth did not record a confirmation email."
      : null
    : mail.reason;

  // ── 7. Close the audit row (syncs the order contact emails) ──────────────
  let closed = await finishCorrection(supabase, logId, "succeeded", mailReason, verificationEmail);
  if (closed.kind === "mail_not_sent") {
    // The DB, which reads Auth directly, says nothing was sent: trust it.
    verificationEmail = "failed";
    mailReason = "Supabase Auth did not record a confirmation email.";
    closed = await finishCorrection(supabase, logId, "succeeded", mailReason, "failed");
  } else if (closed.kind === "error") {
    closed = await finishCorrection(supabase, logId, "succeeded", mailReason, verificationEmail);
  }
  const auditRecorded = closed.kind === "ok";

  const account = await reloadAccount(supabase, service, next, id);
  const stillUnverified = !(account?.emailConfirmed ?? false);

  const parts: string[] = [`Correo corregido: ${current} → ${next}. La cuenta, sus pedidos, puntos y cupones siguen intactos.`];
  if (verificationEmail === "sent") {
    parts.push(
      stillUnverified
        ? "Enviamos el enlace de verificación al correo nuevo; la cuenta seguirá sin verificar hasta que el cliente lo abra."
        : "Enviamos el enlace de verificación al correo nuevo."
    );
  } else {
    parts.push(
      `No se pudo enviar el enlace de verificación${mail.ok ? "" : ` (${mail.message})`}. El correo sigue sin verificar: usa «Reenviar verificación» en unos minutos.`
    );
  }
  if (!auditRecorded) {
    parts.push(
      "No se pudo cerrar el registro de auditoría ni actualizar el correo de contacto de sus pedidos; se completará solo cuando vuelvas a buscar la cuenta dentro de unos minutos."
    );
  }

  return {
    ok: true,
    message: parts.join(" "),
    data: {
      previousEmail: current,
      newEmail: next,
      verificationEmail,
      ordersSynced: auditRecorded && closed.kind === "ok" ? closed.synced : null,
      auditRecorded,
      account,
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Resend verification (recovery path)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Sends the standard signup-confirmation email again to the account's CURRENT
 * address. For an unverified account only; audited like every other action.
 */
export async function resendVerificationEmailAction(
  userId: unknown,
  expectedEmail: unknown
): Promise<ActionResult<ResendVerificationResult>> {
  const auth = await authorizeAdmin();
  if (!auth.ok) return auth.result as ActionResult<ResendVerificationResult>;
  const { supabase } = auth;

  if (!isUuid(userId)) return { ok: false, message: "ID de cuenta inválido." };
  const parsed = normalizeEmailInput(expectedEmail);
  if (!parsed.ok) return { ok: false, message: parsed.message };
  const email = parsed.email;

  const service = createServiceClientSafe();
  if (!service) return { ok: false, message: MISSING_SERVICE_KEY };

  const before = await getAuthUser(service, userId);
  if (before.kind === "error") return { ok: false, message: AUTH_UNAVAILABLE };
  if (before.kind === "missing") return { ok: false, message: ACCOUNT_GONE };
  if (!sameEmail(before.user.email, email)) return { ok: false, message: ACCOUNT_CHANGED };
  if (before.user.email_confirmed_at) {
    return alreadyVerified(supabase, service, email, userId);
  }
  const snapshot = toAccountSnapshot(before.user, { profile: null, unclaimedGuestOrders: 0 });
  if (snapshot.restriction) {
    return { ok: false, message: "La cuenta está eliminada, suspendida o es anónima; no se puede enviar el enlace." };
  }
  const priorSentAt = before.user.confirmation_sent_at ?? null;

  const { data: logId, error: beginError } = await supabase.rpc("admin_begin_verification_resend", {
    p_user_id: userId,
    p_email: email,
  });
  if (beginError || typeof logId !== "number") {
    if (/Email already confirmed/i.test(beginError?.message ?? "")) {
      return alreadyVerified(supabase, service, email, userId);
    }
    return { ok: false, message: operationErrorMessage(beginError, MISSING_CORRECTION_MIGRATION) };
  }

  const mail = await sendVerificationEmail(service, email);
  const after = await getAuthUser(service, userId);

  if (after.kind === "found" && after.user.email_confirmed_at) {
    await finishResend(supabase, logId, "already_confirmed", null);
    return alreadyVerified(supabase, service, email, userId);
  }

  const sent =
    mail.ok &&
    (after.kind !== "found" || confirmationSentSince(priorSentAt, after.user.confirmation_sent_at));
  let recorded = await finishResend(
    supabase,
    logId,
    sent ? "succeeded" : "failed",
    sent ? null : mail.ok ? "Supabase Auth did not record a confirmation email." : mail.reason
  );
  let delivered = sent;
  if (sent && recorded === "mail_not_sent") {
    delivered = false;
    recorded = await finishResend(supabase, logId, "failed", "Supabase Auth did not record a confirmation email.");
  }

  const account = await reloadAccount(supabase, service, email, userId);
  if (!delivered) {
    return {
      ok: false,
      message: `No se pudo enviar el enlace de verificación${mail.ok ? "" : ` (${mail.message})`}. Intenta de nuevo en unos minutos.`,
    };
  }
  return {
    ok: true,
    message:
      recorded === "ok"
        ? `Enviamos el enlace de verificación a ${email}.`
        : `Enviamos el enlace de verificación a ${email}, pero no se pudo cerrar el registro de auditoría.`,
    data: { outcome: "sent", account },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

type ParsedCorrection =
  | { ok: true; userId: string; current: string; next: string }
  | { ok: false; message: string };

function parseCorrectionInput(userId: unknown, currentEmail: unknown, newEmail: unknown): ParsedCorrection {
  if (!isUuid(userId)) return { ok: false, message: "ID de cuenta inválido." };
  const current = normalizeEmailInput(currentEmail);
  if (!current.ok) return { ok: false, message: "El correo actual de la cuenta no es válido. Vuelve a buscarla." };
  const next = normalizeEmailInput(newEmail);
  if (!next.ok) return { ok: false, message: `Correo nuevo: ${next.message.charAt(0).toLowerCase()}${next.message.slice(1)}` };
  if (next.email === current.email) {
    return { ok: false, message: "El correo nuevo es igual al actual." };
  }
  return { ok: true, userId, current: current.email, next: next.email };
}

type CorrectableCheck = { ok: true; user: User } | { ok: false; message: string };

/** The Supabase Auth side of every correction rule (the DB repeats them). */
async function checkCorrectable(
  service: ServiceClient,
  userId: string,
  current: string,
  next: string
): Promise<CorrectableCheck> {
  const read = await getAuthUser(service, userId);
  if (read.kind === "error") return { ok: false, message: AUTH_UNAVAILABLE };
  if (read.kind === "missing") return { ok: false, message: ACCOUNT_GONE };
  if (sameEmail(read.user.email, next)) {
    return { ok: false, message: `La cuenta ya tiene el correo ${next}. Vuelve a buscarla.` };
  }
  if (!sameEmail(read.user.email, current)) return { ok: false, message: ACCOUNT_CHANGED };
  const blocked = correctionBlockReason(
    toAccountSnapshot(read.user, { profile: null, unclaimedGuestOrders: 0 })
  );
  if (blocked) return { ok: false, message: blocked };
  return { ok: true, user: read.user };
}

function beginMessage(error: PostgrestError | null): string {
  if (/Email already confirmed/i.test(error?.message ?? "")) {
    return "El correo actual ya está verificado; no se puede corregir desde aquí.";
  }
  return operationErrorMessage(error, MISSING_CORRECTION_MIGRATION);
}

type MailResult = { ok: true } | { ok: false; reason: string; message: string };

/**
 * The standard "confirm your signup" email (same template and flow as
 * registration), to `email`. Sent with the service-role client so a CAPTCHA
 * on public auth endpoints does not apply. GoTrue answers 200 even when it
 * sends nothing, so callers verify confirmation_sent_at afterwards.
 */
async function sendVerificationEmail(service: ServiceClient, email: string): Promise<MailResult> {
  try {
    const { error } = await service.auth.resend({
      type: "signup",
      email,
      options: { emailRedirectTo: `${getAppBaseUrl()}/auth/callback` },
    });
    if (!error) return { ok: true };
    const reason = describeError(error);
    console.error("[admin/verificar-correo] verification email failed", { reason });
    const rateLimited = error.status === 429 || /rate.?limit/i.test(`${error.code ?? ""} ${error.message}`);
    return {
      ok: false,
      reason,
      message: rateLimited
        ? "Supabase limita la cantidad de correos; espera unos minutos"
        : "Supabase no pudo enviar el correo",
    };
  } catch (err) {
    const reason = describeError(err instanceof Error ? err.message : err);
    console.error("[admin/verificar-correo] verification email threw", { reason });
    return { ok: false, reason, message: "Supabase no pudo enviar el correo" };
  }
}

type FinishOutcome =
  | { kind: "ok"; synced: number }
  | { kind: "changed" }
  | { kind: "mail_not_sent" }
  | { kind: "error" };

async function finishCorrection(
  supabase: Session,
  logId: number,
  status: "succeeded" | "failed",
  error: string | null,
  verificationEmail: "sent" | "failed" | null
): Promise<FinishOutcome> {
  const { data, error: rpcError } = await supabase.rpc("admin_finish_auth_operation", {
    p_log_id: logId,
    p_status: status,
    p_error: error?.slice(0, 500) ?? undefined,
    p_verification_email: verificationEmail ?? undefined,
  });
  if (!rpcError) return { kind: "ok", synced: count(data) };
  const msg = rpcError.message ?? "";
  if (/Email was changed/i.test(msg)) return { kind: "changed" };
  if (/Verification email not sent/i.test(msg)) return { kind: "mail_not_sent" };
  console.error("[admin/verificar-correo] could not close correction audit row", { logId, status, error: msg });
  return { kind: "error" };
}

async function finishResend(
  supabase: Session,
  logId: number,
  status: "succeeded" | "failed" | "already_confirmed",
  error: string | null
): Promise<"ok" | "mail_not_sent" | "error"> {
  const { error: rpcError } = await supabase.rpc("admin_finish_auth_operation", {
    p_log_id: logId,
    p_status: status,
    p_error: error?.slice(0, 500) ?? undefined,
  });
  if (!rpcError) return "ok";
  if (/Verification email not sent/i.test(rpcError.message ?? "")) return "mail_not_sent";
  console.error("[admin/verificar-correo] could not close resend audit row", { logId, status, error: rpcError.message });
  return "error";
}

async function alreadyVerified(
  supabase: Session,
  service: ServiceClient,
  email: string,
  userId: string
): Promise<ActionResult<ResendVerificationResult>> {
  return {
    ok: false,
    message: "Este correo ya está verificado. No hace falta reenviar el enlace.",
    data: { outcome: "already_confirmed", account: await reloadAccount(supabase, service, email, userId) },
  };
}

function count(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}
