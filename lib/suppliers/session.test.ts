import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  applySetCookies,
  cookieHeader,
  decryptSession,
  encryptSession,
  isSessionUsable,
  sessionKeyFromEnv,
} from "./session";

const NOW = Date.parse("2026-11-30T12:00:00Z");

describe("session encryption", () => {
  const key = randomBytes(32);

  it("round-trips and never stores plaintext", () => {
    const session = { cookies: { ec_may_session: "secret-value" }, expiresAt: "2026-12-01T00:00:00.000Z" };
    const payload = encryptSession(session, key);
    expect(payload).not.toContain("secret-value");
    expect(payload).not.toContain("ec_may_session");
    expect(decryptSession(payload, key)).toEqual(session);
  });

  it("refuses a wrong key or a tampered payload", () => {
    const payload = encryptSession({ cookies: { a: "b" }, expiresAt: null }, key);
    expect(decryptSession(payload, randomBytes(32))).toBeNull();
    const parts = payload.split(".");
    parts[3] = Buffer.from("tampered").toString("base64");
    expect(decryptSession(parts.join("."), key)).toBeNull();
    expect(decryptSession("garbage", key)).toBeNull();
  });

  it("accepts a 32-byte key as base64 or hex and nothing shorter", () => {
    const raw = randomBytes(32);
    expect(sessionKeyFromEnv(raw.toString("base64"))?.equals(raw)).toBe(true);
    expect(sessionKeyFromEnv(raw.toString("hex"))?.equals(raw)).toBe(true);
    expect(sessionKeyFromEnv("short")).toBeNull();
    expect(sessionKeyFromEnv(undefined)).toBeNull();
  });
});

describe("cookie jar", () => {
  it("collects cookies, tracks the earliest expiry and builds the header", () => {
    const jar = applySetCookies(
      null,
      [
        "ec_may_session=abc; Path=/; HttpOnly; Max-Age=3600",
        "pref=1; Expires=Wed, 30 Dec 2026 12:00:00 GMT; Path=/",
      ],
      NOW
    );
    expect(jar.cookies).toEqual({ ec_may_session: "abc", pref: "1" });
    expect(jar.expiresAt).toBe(new Date(NOW + 3600_000).toISOString());
    expect(cookieHeader(jar.cookies)).toBe("ec_may_session=abc; pref=1");
  });

  it("deletes cookies the server expires", () => {
    const jar = applySetCookies({ cookies: { a: "1", b: "2" }, expiresAt: null }, ["a=; Max-Age=0", "b=deleted; Path=/"], NOW);
    expect(jar.cookies).toEqual({});
  });

  it("session cookies have no expiry hint", () => {
    expect(applySetCookies(null, ["s=1; Path=/; HttpOnly"], NOW).expiresAt).toBeNull();
  });

  it("isSessionUsable: empty or expired jars are not reused", () => {
    expect(isSessionUsable(null, NOW)).toBe(false);
    expect(isSessionUsable({ cookies: {}, expiresAt: null }, NOW)).toBe(false);
    expect(isSessionUsable({ cookies: { s: "1" }, expiresAt: new Date(NOW - 1).toISOString() }, NOW)).toBe(false);
    expect(isSessionUsable({ cookies: { s: "1" }, expiresAt: null }, NOW)).toBe(true);
  });
});
