import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { StoredSession } from "./types";

/**
 * Supplier portal session handling: a minimal cookie jar plus at-rest
 * encryption for the copy kept in public.supplier_sessions.
 *
 * Why persist at all: the sync runs as short serverless invocations, so without
 * a stored session every run would log in again (48 logins a day at a 30-minute
 * cadence). Reusing the session the portal already gave us is what a normal
 * browser does, and it keeps automated logins to the minimum.
 *
 * The cookie is a credential-equivalent, so:
 *   - it is encrypted (AES-256-GCM) with SUPPLIER_SESSION_KEY before it leaves
 *     the process; the table is service-role only on top of that;
 *   - without the key nothing is persisted (the sync simply logs in each run);
 *   - it is never logged and never returned to any client - the admin panel only
 *     sees timestamps (admin_supplier_session_status).
 */

const ALGORITHM = "aes-256-gcm";
const VERSION = "v1";

/** The 32-byte key from SUPPLIER_SESSION_KEY (base64 or hex), or null. */
export function sessionKeyFromEnv(raw: string | undefined): Buffer | null {
  const value = raw?.trim();
  if (!value) return null;
  const candidates = [
    /^[0-9a-f]{64}$/i.test(value) ? Buffer.from(value, "hex") : null,
    Buffer.from(value, "base64"),
  ];
  for (const key of candidates) if (key && key.length === 32) return key;
  return null;
}

export function encryptSession(session: StoredSession, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(session), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString("base64"), tag.toString("base64"), body.toString("base64")].join(".");
}

/** Null for anything that does not decrypt to a well-formed session. */
export function decryptSession(payload: string, key: Buffer): StoredSession | null {
  try {
    const [version, iv, tag, body] = payload.split(".");
    if (version !== VERSION || !iv || !tag || !body) return null;
    const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(iv, "base64"));
    decipher.setAuthTag(Buffer.from(tag, "base64"));
    const json = Buffer.concat([decipher.update(Buffer.from(body, "base64")), decipher.final()]).toString("utf8");
    const parsed = JSON.parse(json) as StoredSession;
    if (!parsed || typeof parsed !== "object" || typeof parsed.cookies !== "object") return null;
    return { cookies: { ...parsed.cookies }, expiresAt: parsed.expiresAt ?? null };
  } catch {
    return null;
  }
}

/** True when the session carries cookies and none of what we know says it expired. */
export function isSessionUsable(session: StoredSession | null, now = Date.now()): session is StoredSession {
  if (!session || Object.keys(session.cookies).length === 0) return false;
  if (session.expiresAt && Date.parse(session.expiresAt) <= now) return false;
  return true;
}

/** `Cookie:` header value for a jar. */
export function cookieHeader(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
}

interface SetCookie {
  name: string;
  value: string;
  /** ms epoch, or null for a session cookie. */
  expires: number | null;
  /** The server asked to delete it (Max-Age<=0 or an expiry in the past). */
  deleted: boolean;
}

function parseSetCookie(line: string, now: number): SetCookie | null {
  const [pair, ...attrs] = line.split(";");
  const eq = pair.indexOf("=");
  if (eq <= 0) return null;
  const name = pair.slice(0, eq).trim();
  const value = pair.slice(eq + 1).trim();
  if (!name) return null;

  let expires: number | null = null;
  let deleted = false;
  for (const attr of attrs) {
    const [rawKey, ...rest] = attr.split("=");
    const key = rawKey.trim().toLowerCase();
    const v = rest.join("=").trim();
    if (key === "max-age") {
      const secs = Number(v);
      if (Number.isFinite(secs)) {
        if (secs <= 0) deleted = true;
        else expires = now + secs * 1000;
      }
    } else if (key === "expires" && expires === null) {
      const at = Date.parse(v);
      if (Number.isFinite(at)) {
        if (at <= now) deleted = true;
        else expires = at;
      }
    }
  }
  if (value === "" || value.toLowerCase() === "deleted") deleted = true;
  return { name, value, expires, deleted };
}

/** The Set-Cookie lines of a response (undici exposes getSetCookie()). */
export function setCookieLines(headers: Headers): string[] {
  const withGetter = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof withGetter.getSetCookie === "function") return withGetter.getSetCookie();
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

/**
 * Apply a response's Set-Cookie lines to a jar. Returns the new jar and the
 * earliest expiry among the cookies it holds (null when all are session
 * cookies or the jar is empty).
 */
export function applySetCookies(
  jar: StoredSession | null,
  lines: readonly string[],
  now = Date.now()
): StoredSession {
  const cookies: Record<string, string> = { ...(jar?.cookies ?? {}) };
  const expiries = new Map<string, number>();
  if (jar?.expiresAt) {
    // Keep the previous earliest expiry for cookies we do not hear about again.
    for (const name of Object.keys(cookies)) expiries.set(name, Date.parse(jar.expiresAt));
  }
  for (const line of lines) {
    const c = parseSetCookie(line, now);
    if (!c) continue;
    if (c.deleted) {
      delete cookies[c.name];
      expiries.delete(c.name);
      continue;
    }
    cookies[c.name] = c.value;
    if (c.expires !== null) expiries.set(c.name, c.expires);
    else expiries.delete(c.name);
  }
  const live = [...expiries.entries()].filter(([name]) => name in cookies).map(([, at]) => at);
  const earliest = live.length ? Math.min(...live) : null;
  return { cookies, expiresAt: earliest !== null && Number.isFinite(earliest) ? new Date(earliest).toISOString() : null };
}
