import { describe, expect, it } from "vitest";
import { getCronSecret, getEclipseCredentials, liveFetchGate } from "./env";

const env = (o: Record<string, string>) => o as unknown as NodeJS.ProcessEnv;

describe("supplier environment gate", () => {
  it("is closed unless SUPPLIER_SYNC_LIVE_FETCH is exactly 'true'", () => {
    expect(liveFetchGate(env({}))).toEqual({ allowed: false, reason: "live_fetch_disabled" });
    expect(liveFetchGate(env({ SUPPLIER_SYNC_LIVE_FETCH: "1" })).allowed).toBe(false);
    expect(liveFetchGate(env({ SUPPLIER_SYNC_LIVE_FETCH: "true" })).allowed).toBe(true);
  });

  it("never lets a Vercel Preview contact the supplier by default", () => {
    expect(liveFetchGate(env({ SUPPLIER_SYNC_LIVE_FETCH: "true", VERCEL_ENV: "preview" }))).toEqual({
      allowed: false,
      reason: "preview_deployment",
    });
    expect(liveFetchGate(env({ SUPPLIER_SYNC_LIVE_FETCH: "true", VERCEL_ENV: "production" })).allowed).toBe(true);
  });

  it("needs both credentials", () => {
    expect(getEclipseCredentials(env({ ECLIPSE_PORTAL_EMAIL: "a@b.c" }))).toBeNull();
    expect(getEclipseCredentials(env({ ECLIPSE_PORTAL_EMAIL: "a@b.c", ECLIPSE_PORTAL_PASSWORD: "x" }))).toEqual({
      email: "a@b.c",
      password: "x",
    });
  });

  it("treats a short cron secret as no secret", () => {
    expect(getCronSecret(env({ SUPPLIER_SYNC_CRON_SECRET: "short" }))).toBeNull();
    expect(getCronSecret(env({ SUPPLIER_SYNC_CRON_SECRET: "x".repeat(32) }))).toBe("x".repeat(32));
  });
});
