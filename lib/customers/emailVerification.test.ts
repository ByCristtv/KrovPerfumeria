import { describe, it, expect } from "vitest";
import type { User } from "@supabase/supabase-js";
import {
  MAX_EMAIL_LENGTH,
  canManuallyConfirm,
  getAccountRestriction,
  isUuid,
  normalizeEmailInput,
  toAccountSnapshot,
} from "./emailVerification";

const NOW = new Date("2026-12-08T12:00:00Z");

function user(overrides: Partial<User> = {}): User {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    aud: "authenticated",
    email: "ana@correo.com",
    created_at: "2026-12-01T10:00:00Z",
    app_metadata: { provider: "email", providers: ["email"] },
    user_metadata: { full_name: "Ana", secret_note: "x" },
    identities: [
      {
        id: "i1",
        user_id: "11111111-1111-4111-8111-111111111111",
        identity_id: "i1",
        provider: "email",
        identity_data: { email: "ana@correo.com" },
      },
    ],
    ...overrides,
  } as User;
}

describe("normalizeEmailInput", () => {
  it("trims and lowercases", () => {
    expect(normalizeEmailInput("  Ana.Solano@Correo.COM ")).toEqual({
      ok: true,
      email: "ana.solano@correo.com",
    });
  });

  it("keeps characters that are wildcards in LIKE (exact match downstream)", () => {
    expect(normalizeEmailInput("ana_s%x@correo.com")).toEqual({ ok: true, email: "ana_s%x@correo.com" });
  });

  it.each([undefined, null, 42, {}, ["a@b.co"]])("rejects non-string %p", (raw) => {
    expect(normalizeEmailInput(raw).ok).toBe(false);
  });

  it.each(["", "   ", "ana", "ana@", "@correo.com", "ana@correo", "a b@correo.com", "a@@b.com"])(
    "rejects %p",
    (raw) => {
      expect(normalizeEmailInput(raw).ok).toBe(false);
    }
  );

  it("rejects oversized input", () => {
    const long = `${"a".repeat(MAX_EMAIL_LENGTH)}@correo.com`;
    expect(normalizeEmailInput(long).ok).toBe(false);
  });
});

describe("isUuid", () => {
  it("accepts a uuid and refuses anything else", () => {
    expect(isUuid("11111111-1111-4111-8111-111111111111")).toBe(true);
    expect(isUuid("11111111-1111-4111-8111-11111111111")).toBe(false);
    expect(isUuid("'; drop table users; --")).toBe(false);
    expect(isUuid(123)).toBe(false);
  });
});

describe("getAccountRestriction", () => {
  it("is null for a normal account", () => {
    expect(getAccountRestriction(user(), NOW)).toBeNull();
  });
  it("flags deleted, anonymous and currently banned accounts", () => {
    expect(getAccountRestriction(user({ deleted_at: "2026-12-02T00:00:00Z" }), NOW)).toBe("deleted");
    expect(getAccountRestriction(user({ is_anonymous: true }), NOW)).toBe("anonymous");
    expect(getAccountRestriction(user({ banned_until: "2027-01-01T00:00:00Z" }), NOW)).toBe("banned");
  });
  it("ignores a ban that already ended", () => {
    expect(getAccountRestriction(user({ banned_until: "2026-01-01T00:00:00Z" }), NOW)).toBeNull();
  });
});

describe("toAccountSnapshot", () => {
  it("reads the verification status from email_confirmed_at only", () => {
    const unconfirmed = toAccountSnapshot(user(), {
      profile: { fullName: "Ana", role: "customer" },
      unclaimedGuestOrders: 0,
      now: NOW,
    });
    expect(unconfirmed.emailConfirmed).toBe(false);
    expect(unconfirmed.emailConfirmedAt).toBeNull();

    const confirmed = toAccountSnapshot(user({ email_confirmed_at: "2026-12-03T00:00:00Z" }), {
      profile: null,
      unclaimedGuestOrders: 0,
      now: NOW,
    });
    expect(confirmed.emailConfirmed).toBe(true);
  });

  it("a profile does NOT imply a confirmed email", () => {
    const snap = toAccountSnapshot(user(), {
      profile: { fullName: "Ana", role: "customer" },
      unclaimedGuestOrders: 2,
      now: NOW,
    });
    expect(snap.profile).not.toBeNull();
    expect(snap.emailConfirmed).toBe(false);
    expect(canManuallyConfirm(snap)).toBe(true);
  });

  it("never carries metadata, identities or tokens to the browser", () => {
    const snap = toAccountSnapshot(user(), { profile: null, unclaimedGuestOrders: 0, now: NOW });
    const json = JSON.stringify(snap);
    expect(json).not.toContain("secret_note");
    expect(json).not.toContain("identity_data");
    expect(Object.keys(snap)).not.toEqual(
      expect.arrayContaining(["user_metadata", "app_metadata", "identities"])
    );
    expect(snap.providers).toEqual(["email"]);
  });

  it("dedupes and sorts providers", () => {
    const snap = toAccountSnapshot(
      user({
        identities: [
          { provider: "google" },
          { provider: "email" },
          { provider: "google" },
        ] as User["identities"],
      }),
      { profile: null, unclaimedGuestOrders: 0, now: NOW }
    );
    expect(snap.providers).toEqual(["email", "google"]);
  });

  it("sanitises the guest order count", () => {
    const snap = toAccountSnapshot(user(), { profile: null, unclaimedGuestOrders: -3, now: NOW });
    expect(snap.unclaimedGuestOrders).toBe(0);
  });
});

describe("canManuallyConfirm", () => {
  it("only for unconfirmed, unrestricted accounts with an email", () => {
    expect(canManuallyConfirm({ emailConfirmed: false, restriction: null, email: "a@b.co" })).toBe(true);
    expect(canManuallyConfirm({ emailConfirmed: true, restriction: null, email: "a@b.co" })).toBe(false);
    expect(canManuallyConfirm({ emailConfirmed: false, restriction: "banned", email: "a@b.co" })).toBe(false);
    expect(canManuallyConfirm({ emailConfirmed: false, restriction: null, email: "" })).toBe(false);
  });
});
