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
