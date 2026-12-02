import type { FetchOutcome, StoredSession } from "../types";
import type { SupplierCredentials } from "../env";
import { applySetCookies, cookieHeader, isSessionUsable, setCookieLines } from "../session";
import { detectPageSignals, ECLIPSE_ROW_CLASS } from "./parser";

/**
 * Eclipse wholesale portal fetcher: the ordinary, legitimate login a person
 * makes in a browser, done with plain HTTP and the fewest requests possible.
 *
 * Verified anonymously (no credentials) on 2026-11-29:
 *   GET  /portal-mayorista        -> 302 to /mayoristas/ingresar when logged out
 *   GET  /mayoristas/ingresar     -> a plain HTML form, POST to the same URL,
 *                                    fields ec_may_user / ec_may_pass, no nonce,
 *                                    no CAPTCHA markup
 *   The same page also has a password-RESET form (ec_may_reset). This module
 *   never names, reads or submits it.
 * NOT verified (needs the owner's first dry run): which cookie(s) the login
 * sets, how long they last, and whether the catalog loads in one response.
 *
 * Request budget per run:
 *   session still valid  -> 1 request  (GET portal)
 *   session expired      -> 4 requests (GET portal, GET login page, POST login,
 *                                       GET portal)
 *   never more than ONE login attempt per run, and no retries inside a run: the
 *   caller records an auth failure and the database pauses the sync after
 *   suppliers.max_auth_failures consecutive ones.
 *
 * Stop conditions (never worked around): HTTP 403 / 429 / 503, a Cloudflare
 * challenge or "cf-mitigated" header, or any CAPTCHA markup on the login page
 * -> `blocked`. The run stops and the sync pauses until an admin resumes it.
 *
 * Nothing here logs. Error details are fixed strings plus status codes; they
 * never contain credentials, cookies or page content.
 */

export const ECLIPSE_BASE_URL = "https://eclipseperfumes.cr";
export const ECLIPSE_PORTAL_PATH = "/portal-mayorista";
export const ECLIPSE_LOGIN_PATH = "/mayoristas/ingresar";

const MAX_BYTES = 15 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const CAPTCHA = /g-recaptcha|grecaptcha|cf-turnstile|h-captcha|hcaptcha|data-sitekey/i;
const LOGIN_FIELDS = [/name\s*=\s*["']?ec_may_user\b/i, /name\s*=\s*["']?ec_may_pass\b/i];

export interface EclipseFetcherOptions {
  credentials: SupplierCredentials | null;
  userAgent: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
}

interface RawResponse {
  status: number;
  location: string | null;
  setCookies: string[];
  mitigated: string | null;
  body: string;
}

type Page =
  | { kind: "portal"; status: number; body: string; jar: StoredSession }
  | { kind: "logged_out"; jar: StoredSession }
  | { kind: "blocked"; status: number; detail: string }
  | { kind: "unexpected"; status: number; detail: string };

class NetworkError extends Error {}

function isLoginPath(pathname: string): boolean {
  return pathname.replace(/\/+$/, "") === ECLIPSE_LOGIN_PATH;
}

export function createEclipseFetcher(opts: EclipseFetcherOptions) {
  const doFetch = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const now = opts.now ?? Date.now;

  async function send(
    path: string,
    jar: StoredSession | null,
    init: { method: "GET" | "POST"; body?: string; referer?: string } = { method: "GET" }
  ): Promise<RawResponse> {
    const headers: Record<string, string> = {
      "user-agent": opts.userAgent,
      accept: "text/html,application/xhtml+xml",
      "accept-language": "es-CR,es;q=0.9",
    };
    if (jar && Object.keys(jar.cookies).length > 0) headers.cookie = cookieHeader(jar.cookies);
    if (init.method === "POST") {
      headers["content-type"] = "application/x-www-form-urlencoded";
      headers.origin = ECLIPSE_BASE_URL;
      if (init.referer) headers.referer = init.referer;
    }

    let res: Response;
    try {
      res = await doFetch(new URL(path, ECLIPSE_BASE_URL).toString(), {
        method: init.method,
        headers,
        body: init.body,
        redirect: "manual",
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const name = err instanceof Error ? err.name : "Error";
      throw new NetworkError(`${init.method} ${path} failed (${name})`);
    }

    let body = "";
    try {
      body = await res.text();
    } catch {
      throw new NetworkError(`${init.method} ${path}: body could not be read`);
    }
    if (body.length > MAX_BYTES) {
      throw new NetworkError(`${init.method} ${path}: body larger than ${MAX_BYTES} bytes`);
    }

    return {
      status: res.status,
      location: res.headers.get("location"),
      setCookies: setCookieLines(res.headers),
      mitigated: res.headers.get("cf-mitigated"),
      body,
    };
  }

  function blockedReason(r: RawResponse): string | null {
    if (r.mitigated) return `challenge header (${r.status})`;
    if (r.status === 403 || r.status === 429 || r.status === 503) return `HTTP ${r.status}`;
    if (detectPageSignals(r.body, 0).challenge) return `challenge page (${r.status})`;
    return null;
  }

  /** GET a page, following same-origin redirects that do not lead to the login. */
  async function getPage(path: string, jar: StoredSession): Promise<Page> {
    let current = path;
    let cookies = jar;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const r = await send(current, cookies);
      cookies = applySetCookies(cookies, r.setCookies, now());

      const blocked = blockedReason(r);
      if (blocked) return { kind: "blocked", status: r.status, detail: blocked };

      if (r.status >= 300 && r.status < 400) {
        if (!r.location) return { kind: "unexpected", status: r.status, detail: "redirect without location" };
        const next = new URL(r.location, new URL(current, ECLIPSE_BASE_URL));
        if (next.origin !== ECLIPSE_BASE_URL) {
          return { kind: "unexpected", status: r.status, detail: "redirect to another origin" };
        }
        if (isLoginPath(next.pathname)) return { kind: "logged_out", jar: cookies };
        current = next.pathname + next.search;
        continue;
      }

      if (r.status !== 200) return { kind: "unexpected", status: r.status, detail: `HTTP ${r.status}` };

      const signals = detectPageSignals(r.body);
      if (signals.loginForm && !r.body.includes(ECLIPSE_ROW_CLASS)) return { kind: "logged_out", jar: cookies };
      return { kind: "portal", status: r.status, body: r.body, jar: cookies };
    }
    return { kind: "unexpected", status: 0, detail: "too many redirects" };
  }

  function fromPage(page: Exclude<Page, { kind: "portal" | "logged_out" }>, discard: boolean): FetchOutcome {
    return {
      kind: page.kind === "blocked" ? "blocked" : "unexpected",
      httpStatus: page.status || undefined,
      detail: page.detail,
      discardSession: discard,
    };
  }

  async function fetchCatalog({ session }: { session: StoredSession | null }): Promise<FetchOutcome> {
    if (!opts.credentials) {
      return { kind: "not_configured", detail: "Supplier credentials are not configured on this environment." };
    }
    try {
      // 1. Reuse the session the portal gave us last time, if it still looks valid.
      let discardSession = false;
      if (isSessionUsable(session, now())) {
        const page = await getPage(ECLIPSE_PORTAL_PATH, session);
        if (page.kind === "portal") {
          return { kind: "ok", html: page.body, httpStatus: page.status, sessionReused: true, session: page.jar };
        }
        if (page.kind !== "logged_out") return fromPage(page, false);
        discardSession = true; // expired: log in again below
      }

      // 2. The login page: confirm it is still the plain form we know, with no
      //    CAPTCHA, before any credential is sent.
      const fresh: StoredSession = { cookies: {}, expiresAt: null };
      const loginPage = await send(ECLIPSE_LOGIN_PATH, fresh);
      const blocked = blockedReason(loginPage);
      if (blocked) return { kind: "blocked", httpStatus: loginPage.status, detail: blocked, discardSession };
      if (loginPage.status !== 200) {
        return { kind: "unexpected", httpStatus: loginPage.status, detail: `login page HTTP ${loginPage.status}`, discardSession };
      }
      if (CAPTCHA.test(loginPage.body)) {
        return { kind: "blocked", httpStatus: 200, detail: "CAPTCHA present on the login page", discardSession };
      }
      if (!LOGIN_FIELDS.every((re) => re.test(loginPage.body))) {
        return { kind: "unexpected", httpStatus: 200, detail: "login form structure changed", discardSession };
      }
      let jar = applySetCookies(fresh, loginPage.setCookies, now());

      // 3. One login attempt.
      const form = new URLSearchParams({
        ec_may_user: opts.credentials.email,
        ec_may_pass: opts.credentials.password,
      });
      const login = await send(ECLIPSE_LOGIN_PATH, jar, {
        method: "POST",
        body: form.toString(),
        referer: new URL(ECLIPSE_LOGIN_PATH, ECLIPSE_BASE_URL).toString(),
      });
      const loginBlocked = blockedReason(login);
      if (loginBlocked) return { kind: "blocked", httpStatus: login.status, detail: loginBlocked, discardSession: true };
      jar = applySetCookies(jar, login.setCookies, now());

      // 4. The portal, with the new session. Still the login page = rejected.
      const page = await getPage(ECLIPSE_PORTAL_PATH, jar);
      if (page.kind === "portal") {
        return { kind: "ok", html: page.body, httpStatus: page.status, sessionReused: false, session: page.jar };
      }
      if (page.kind === "logged_out") {
        return {
          kind: "auth_failed",
          httpStatus: login.status,
          detail: "The portal did not accept the login (still redirected to the login page).",
          discardSession: true,
        };
      }
      return fromPage(page, true);
    } catch (err) {
      if (err instanceof NetworkError) return { kind: "network", detail: err.message };
      return { kind: "unexpected", detail: "unexpected fetcher error" };
    }
  }

  return { fetchCatalog };
}
