import { describe, expect, it } from "vitest";
import { createEclipseFetcher, ECLIPSE_LOGIN_PATH, ECLIPSE_PORTAL_PATH } from "./fetcher";
import { fixture, portalPage } from "./__fixtures__/build";

/**
 * The fetcher against a scripted fake portal: no network, no credentials.
 * Each test lists the responses the "portal" gives, in order, and asserts
 * which requests were made - the request budget is part of the contract.
 */

interface Scripted {
  status: number;
  body?: string;
  headers?: Record<string, string | string[]>;
}

function fakePortal(script: Scripted[]) {
  const calls: Array<{ method: string; path: string; cookie: string | null; body: string | null }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const u = new URL(url);
    const headers = new Headers(init.headers as Record<string, string>);
    calls.push({
      method: init.method ?? "GET",
      path: u.pathname,
      cookie: headers.get("cookie"),
      body: typeof init.body === "string" ? init.body : null,
    });
    const next = script.shift();
    if (!next) throw new TypeError("unexpected request");
    const h = new Headers();
    for (const [k, v] of Object.entries(next.headers ?? {})) {
      for (const value of Array.isArray(v) ? v : [v]) h.append(k, value);
    }
    return new Response(next.body ?? "", { status: next.status, headers: h });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const credentials = { email: "owner@example.test", password: "not-a-real-password" };
const PORTAL = portalPage(3);
const LOGIN = fixture("login.html");
const toLogin = { status: 302, headers: { location: "https://eclipseperfumes.cr/mayoristas/ingresar" } };

function fetcher(script: Scripted[], creds: typeof credentials | null = credentials) {
  const portal = fakePortal(script);
  return {
    ...portal,
    run: (session: { cookies: Record<string, string>; expiresAt: string | null } | null = null) =>
      createEclipseFetcher({ credentials: creds, userAgent: "test", fetchImpl: portal.fetchImpl }).fetchCatalog({ session }),
  };
}

describe("eclipse fetcher", () => {
  it("reuses a valid session with ONE request", async () => {
    const f = fetcher([{ status: 200, body: PORTAL }]);
    const out = await f.run({ cookies: { ec_may: "s1" }, expiresAt: null });
    expect(out).toMatchObject({ kind: "ok", sessionReused: true, httpStatus: 200 });
    expect(f.calls).toEqual([{ method: "GET", path: ECLIPSE_PORTAL_PATH, cookie: "ec_may=s1", body: null }]);
  });

  it("logs in once when the session expired (4 requests) and returns the new session", async () => {
    const f = fetcher([
      toLogin,
      { status: 200, body: LOGIN, headers: { "set-cookie": "pre=1; Path=/" } },
      { status: 302, headers: { location: "/portal-mayorista", "set-cookie": "ec_may=new; Path=/; Max-Age=86400" } },
      { status: 200, body: PORTAL },
    ]);
    const out = await f.run({ cookies: { ec_may: "old" }, expiresAt: null });
    expect(out.kind).toBe("ok");
    if (out.kind === "ok") {
      expect(out.sessionReused).toBe(false);
      expect(out.session?.cookies).toEqual({ pre: "1", ec_may: "new" });
    }
    expect(f.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `GET ${ECLIPSE_PORTAL_PATH}`,
      `GET ${ECLIPSE_LOGIN_PATH}`,
      `POST ${ECLIPSE_LOGIN_PATH}`,
      `GET ${ECLIPSE_PORTAL_PATH}`,
    ]);
    // Only the two login fields are posted - never the reset form.
    const post = f.calls[2];
    expect(new URLSearchParams(post.body ?? "").toString()).toBe(
      new URLSearchParams({ ec_may_user: credentials.email, ec_may_pass: credentials.password }).toString()
    );
    expect(post.body).not.toContain("ec_may_reset");
  });

  it("goes straight to login when there is no stored session", async () => {
    const f = fetcher([
      { status: 200, body: LOGIN },
      { status: 302, headers: { location: "/portal-mayorista", "set-cookie": "ec_may=new" } },
      { status: 200, body: PORTAL },
    ]);
    expect((await f.run(null)).kind).toBe("ok");
    expect(f.calls).toHaveLength(3);
  });

  it("reports auth_failed (and discards the session) when the login is not accepted; no retry", async () => {
    const f = fetcher([{ status: 200, body: LOGIN }, { status: 200, body: LOGIN }, toLogin]);
    const out = await f.run(null);
    expect(out).toMatchObject({ kind: "auth_failed", discardSession: true });
    expect(f.calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it.each([
    ["HTTP 403", { status: 403, body: "Forbidden" }],
    ["HTTP 429", { status: 429, body: "Too many" }],
    ["HTTP 503", { status: 503, body: "Unavailable" }],
    ["a challenge page", { status: 200, body: fixture("challenge.html") }],
    ["a cf-mitigated header", { status: 200, body: PORTAL, headers: { "cf-mitigated": "challenge" } }],
  ])("stops as blocked on %s, without logging in", async (_label, response) => {
    const f = fetcher([response as Scripted]);
    const out = await f.run({ cookies: { ec_may: "s" }, expiresAt: null });
    expect(out.kind).toBe("blocked");
    expect(f.calls).toHaveLength(1);
  });

  it("never sends credentials when the login page shows a CAPTCHA", async () => {
    const f = fetcher([{ status: 200, body: LOGIN.replace("</form>", '<div class="g-recaptcha" data-sitekey="x"></div></form>') }]);
    const out = await f.run(null);
    expect(out).toMatchObject({ kind: "blocked" });
    expect(f.calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("never sends credentials when the login form changed", async () => {
    const f = fetcher([{ status: 200, body: "<html><body><form><input name='email'></form></body></html>" }]);
    const out = await f.run(null);
    expect(out).toMatchObject({ kind: "unexpected" });
    expect(f.calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("refuses a redirect to another origin", async () => {
    const f = fetcher([{ status: 302, headers: { location: "https://evil.example/portal" } }]);
    const out = await f.run({ cookies: { ec_may: "s" }, expiresAt: null });
    expect(out).toMatchObject({ kind: "unexpected" });
  });

  it("maps network errors to 'network' without leaking anything", async () => {
    const fetchImpl = (async () => {
      throw new TypeError("connect ECONNREFUSED");
    }) as unknown as typeof fetch;
    const out = await createEclipseFetcher({ credentials, userAgent: "t", fetchImpl }).fetchCatalog({ session: null });
    expect(out.kind).toBe("network");
    if (out.kind !== "ok") expect(out.detail).not.toContain(credentials.password);
  });

  it("does nothing without credentials", async () => {
    const f = fetcher([], null);
    expect((await f.run(null)).kind).toBe("not_configured");
    expect(f.calls).toHaveLength(0);
  });

  it("no error detail ever contains the credentials", async () => {
    const f = fetcher([{ status: 200, body: LOGIN }, { status: 200, body: LOGIN }, toLogin]);
    const out = await f.run(null);
    const text = JSON.stringify(out);
    expect(text).not.toContain(credentials.password);
    expect(text).not.toContain(credentials.email);
  });
});
