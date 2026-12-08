import type { User } from "@supabase/supabase-js";

/**
 * Pure helpers for Admin → Clientes → Verificar correo.
 *
 * Client-safe: no Supabase client, no secrets. The server actions in
 * app/admin/clientes/verificar-correo/actions.ts use them to validate input and
 * to turn a Supabase Auth `User` into the minimal snapshot the browser gets —
 * never the raw user (metadata, identities, factors stay on the server).
 */

/** RFC 5321 path limit; the SQL side accepts up to 320 so this is the gate. */
export const MAX_EMAIL_LENGTH = 254;

// Deliberately simple: one "@", no whitespace, a dot in the domain. Supabase
// Auth is the authority on what was registered; this only stops junk and
// oversized input before it reaches the database.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type EmailInputResult = { ok: true; email: string } | { ok: false; message: string };

/** Trim + lowercase + validate an email typed by the admin. */
export function normalizeEmailInput(raw: unknown): EmailInputResult {
  if (typeof raw !== "string") {
    return { ok: false, message: "Ingresa un correo electrónico." };
  }
  const email = raw.trim().toLowerCase();
  if (!email) {
    return { ok: false, message: "Ingresa un correo electrónico." };
  }
  if (email.length > MAX_EMAIL_LENGTH || !EMAIL_RE.test(email)) {
    return { ok: false, message: "El correo electrónico no es válido." };
  }
  return { ok: true, email };
}

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

/**
 * Why an account cannot be confirmed manually even though its email is not
 * confirmed. `null` = no restriction.
 *   deleted   — soft-deleted in Supabase Auth.
 *   banned    — banned_until in the future: confirming would not let them in.
 *   anonymous — anonymous sign-in, no email identity to confirm.
 */
export type AccountRestriction = "deleted" | "banned" | "anonymous" | null;

export interface AccountProfileSummary {
  fullName: string | null;
  role: string;
}

/** What the admin UI receives for one Supabase Auth account. */
export interface AuthAccountSnapshot {
  id: string;
  email: string;
  emailConfirmed: boolean;
  emailConfirmedAt: string | null;
  createdAt: string;
  lastSignInAt: string | null;
  confirmationSentAt: string | null;
  /** Sign-in methods, e.g. ["email"], ["google"], ["email", "google"]. */
  providers: string[];
  restriction: AccountRestriction;
  bannedUntil: string | null;
  /** The public.profiles row; null when the signup trigger never created it. */
  profile: AccountProfileSummary | null;
  /** Guest orders with this email that confirmation will attach to the account. */
  unclaimedGuestOrders: number;
  /** Most recent admin email correction of this account (audit log), if any. */
  lastCorrection: EmailCorrectionRecord | null;
}

/** One 'email.correct' row of admin_auth_audit_log, as the UI needs it. */
export interface EmailCorrectionRecord {
  previousEmail: string;
  newEmail: string;
  status: "pending" | "succeeded" | "failed" | "expired";
  /** Whether the verification email to the new address went out. */
  verificationEmail: "sent" | "failed" | null;
  createdAt: string;
  completedAt: string | null;
  error: string | null;
}

const CORRECTION_STATUSES = new Set<EmailCorrectionRecord["status"]>([
  "pending",
  "succeeded",
  "failed",
  "expired",
]);

/**
 * Parses an admin_auth_audit_log row (any shape) into a correction record.
 * Returns null for rows that are not usable corrections, so a malformed row
 * can never break the account card.
 */
export function toCorrectionRecord(row: unknown): EmailCorrectionRecord | null {
  if (!row || typeof row !== "object") return null;
  const r = row as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" && v.length > 0 ? v : null);
  const previousEmail = str(r.target_email);
  const newEmail = str(r.new_email);
  const createdAt = str(r.created_at);
  const status = r.status as EmailCorrectionRecord["status"];
  if (!previousEmail || !newEmail || !createdAt || !CORRECTION_STATUSES.has(status)) return null;
  const verification = r.verification_email;
  return {
    previousEmail,
    newEmail,
    status,
    verificationEmail: verification === "sent" || verification === "failed" ? verification : null,
    createdAt,
    completedAt: str(r.completed_at),
    error: str(r.error),
  };
}

/**
 * What the admin sees about the latest correction. Verification is read from
 * Supabase Auth (account.emailConfirmed), never inferred from the correction:
 *   in_progress           — another request is applying it right now
 *   awaiting_verification — the account now has the corrected address and the
 *                           customer has not opened the link yet
 *   verified              — corrected AND the customer verified the new address
 *   failed                — the last attempt did not change the address
 *   null                  — no correction, or it no longer describes the
 *                           account (the address changed again since)
 */
export type CorrectionState =
  | "in_progress"
  | "awaiting_verification"
  | "verified"
  | "failed"
  | null;

export function getCorrectionState(
  account: Pick<AuthAccountSnapshot, "email" | "emailConfirmed" | "lastCorrection">
): CorrectionState {
  const c = account.lastCorrection;
  if (!c) return null;
  if (c.status === "pending") return "in_progress";
  if (c.status === "failed" || c.status === "expired") return "failed";
  if (c.newEmail.toLowerCase() !== account.email.toLowerCase()) return null;
  return account.emailConfirmed ? "verified" : "awaiting_verification";
}

/**
 * Why the address of this account cannot be corrected by an admin; null when
 * it can. Shared by the UI (disabled button + explanation) and the server.
 *
 * Confirmed accounts are refused on purpose: Supabase keeps the confirmation
 * when an admin changes the address, so the new address would appear verified
 * without the customer ever proving they own it.
 */
export function correctionBlockReason(
  account: Pick<AuthAccountSnapshot, "email" | "emailConfirmed" | "restriction" | "providers">
): string | null {
  if (account.restriction === "deleted") return "La cuenta fue eliminada en Supabase Auth.";
  if (account.restriction === "anonymous") return "Es una cuenta anónima, sin correo.";
  if (account.restriction === "banned") {
    return "La cuenta está suspendida en Supabase Auth. Revisa la suspensión antes de cambiar su correo.";
  }
  if (!account.email) return "La cuenta no tiene correo.";
  if (account.providers.some((p) => p !== "email")) {
    return "La cuenta usa un proveedor externo (por ejemplo Google); su correo lo administra ese proveedor.";
  }
  if (account.emailConfirmed) {
    return "El correo actual ya está verificado, así que la dirección no tiene errores de entrega. Si el cliente quiere otra dirección, debe hacerlo él mismo para verificarla.";
  }
  return null;
}

export function canCorrectEmail(
  account: Pick<AuthAccountSnapshot, "email" | "emailConfirmed" | "restriction" | "providers">
): boolean {
  return correctionBlockReason(account) === null;
}

export function getAccountRestriction(user: User, now: Date = new Date()): AccountRestriction {
  if (user.deleted_at) return "deleted";
  if (user.is_anonymous) return "anonymous";
  if (user.banned_until) {
    const until = Date.parse(user.banned_until);
    if (Number.isNaN(until) || until > now.getTime()) return "banned";
  }
  return null;
}

export function toAccountSnapshot(
  user: User,
  opts: {
    profile: AccountProfileSummary | null;
    unclaimedGuestOrders: number;
    lastCorrection?: EmailCorrectionRecord | null;
    now?: Date;
  }
): AuthAccountSnapshot {
  const providers = Array.from(
    new Set(
      (user.identities ?? [])
        .map((i) => i.provider)
        .filter((p): p is string => typeof p === "string" && p.length > 0)
    )
  ).sort();

  return {
    id: user.id,
    email: user.email ?? "",
    emailConfirmed: Boolean(user.email_confirmed_at),
    emailConfirmedAt: user.email_confirmed_at ?? null,
    createdAt: user.created_at,
    lastSignInAt: user.last_sign_in_at ?? null,
    confirmationSentAt: user.confirmation_sent_at ?? null,
    providers,
    restriction: getAccountRestriction(user, opts.now),
    bannedUntil: user.banned_until ?? null,
    profile: opts.profile,
    unclaimedGuestOrders: Math.max(0, Math.trunc(opts.unclaimedGuestOrders) || 0),
    lastCorrection: opts.lastCorrection ?? null,
  };
}

/** The single rule the UI and the server action both apply. */
export function canManuallyConfirm(account: Pick<AuthAccountSnapshot, "emailConfirmed" | "restriction" | "email">): boolean {
  return !account.emailConfirmed && account.restriction === null && account.email.length > 0;
}

export const RESTRICTION_MESSAGES: Record<Exclude<AccountRestriction, null>, string> = {
  deleted: "La cuenta fue eliminada en Supabase Auth. No se puede confirmar.",
  banned:
    "La cuenta está suspendida en Supabase Auth. Confirmar el correo no le daría acceso; revisa la suspensión primero.",
  anonymous: "Es una cuenta anónima, sin correo que confirmar.",
};
