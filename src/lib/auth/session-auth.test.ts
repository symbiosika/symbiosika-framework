import { describe, test, expect } from "bun:test";
import {
  DEFAULT_PASSKEY_STEP_UP_MAX_AGE_SECONDS,
  evaluatePasskeyStepUp,
  isSessionAuthMethod,
  parseUtcTimestamp,
  requirePasskeyStepUp,
  type SessionAuthContext,
} from "./session-auth";

const NOW = Date.parse("2026-12-05T12:00:00.000Z");
const secondsAgo = (s: number) => new Date(NOW - s * 1000).toISOString();

const ctx = (over: Partial<SessionAuthContext> = {}): SessionAuthContext => ({
  method: "password",
  authenticatedAt: secondsAgo(3600),
  passkeyVerifiedAt: null,
  ...over,
});

describe("parseUtcTimestamp", () => {
  test("reads a timezone-less DB timestamp as UTC", () => {
    expect(parseUtcTimestamp("2026-12-05 12:00:00.123")?.toISOString()).toBe(
      "2026-12-05T12:00:00.123Z"
    );
  });

  test("keeps an explicit zone", () => {
    expect(parseUtcTimestamp("2026-12-05T12:00:00Z")?.toISOString()).toBe(
      "2026-12-05T12:00:00.000Z"
    );
    expect(parseUtcTimestamp("2026-12-05T13:00:00+01:00")?.toISOString()).toBe(
      "2026-12-05T12:00:00.000Z"
    );
  });

  test("returns null for empty or garbage input", () => {
    expect(parseUtcTimestamp(null)).toBeNull();
    expect(parseUtcTimestamp("")).toBeNull();
    expect(parseUtcTimestamp("not a date")).toBeNull();
  });
});

describe("isSessionAuthMethod", () => {
  test("accepts known methods only", () => {
    expect(isSessionAuthMethod("passkey")).toBe(true);
    expect(isSessionAuthMethod("password")).toBe(true);
    expect(isSessionAuthMethod("PASSKEY")).toBe(false);
    expect(isSessionAuthMethod(undefined)).toBe(false);
  });
});

describe("evaluatePasskeyStepUp", () => {
  test("no session → no_session", () => {
    expect(evaluatePasskeyStepUp(null, {}, NOW)).toEqual({
      ok: false,
      reason: "no_session",
    });
  });

  test("impersonation is never satisfied", () => {
    expect(
      evaluatePasskeyStepUp(
        ctx({ passkeyVerifiedAt: secondsAgo(1) }),
        {
          impersonated: true,
        },
        NOW
      )
    ).toEqual({ ok: false, reason: "impersonation" });
    // Even a (theoretically) stamped impersonation session row.
    expect(
      evaluatePasskeyStepUp(
        ctx({ method: "impersonation", passkeyVerifiedAt: secondsAgo(1) }),
        {},
        NOW
      )
    ).toEqual({ ok: false, reason: "impersonation" });
  });

  test("a session without passkey proof → not_verified", () => {
    expect(evaluatePasskeyStepUp(ctx(), {}, NOW)).toEqual({
      ok: false,
      reason: "not_verified",
    });
    // A passkey login without user verification carries no proof either.
    expect(evaluatePasskeyStepUp(ctx({ method: "passkey" }), {}, NOW)).toEqual({
      ok: false,
      reason: "not_verified",
    });
  });

  test("a fresh verification passes, regardless of the login method", () => {
    const r = evaluatePasskeyStepUp(
      ctx({ method: "email_link", passkeyVerifiedAt: secondsAgo(30) }),
      {},
      NOW
    );
    expect(r.ok).toBe(true);
  });

  test("default window is 10 minutes", () => {
    expect(DEFAULT_PASSKEY_STEP_UP_MAX_AGE_SECONDS).toBe(600);
    expect(
      evaluatePasskeyStepUp(
        ctx({ passkeyVerifiedAt: secondsAgo(599) }),
        {},
        NOW
      ).ok
    ).toBe(true);
    expect(
      evaluatePasskeyStepUp(
        ctx({ passkeyVerifiedAt: secondsAgo(601) }),
        {},
        NOW
      )
    ).toEqual({ ok: false, reason: "expired" });
  });

  test("custom maxAge and the session-wide mode", () => {
    const old = ctx({ passkeyVerifiedAt: secondsAgo(4 * 3600) });
    expect(evaluatePasskeyStepUp(old, { maxAgeSeconds: 60 }, NOW).ok).toBe(
      false
    );
    expect(
      evaluatePasskeyStepUp(old, { maxAgeSeconds: "session" }, NOW).ok
    ).toBe(true);
  });

  test("a verification timestamp from the future is not trusted", () => {
    const future = ctx({
      passkeyVerifiedAt: new Date(NOW + 10 * 60_000).toISOString(),
    });
    expect(evaluatePasskeyStepUp(future, {}, NOW)).toEqual({
      ok: false,
      reason: "expired",
    });
  });

  test("rejects an invalid maxAge", () => {
    const fresh = ctx({ passkeyVerifiedAt: secondsAgo(1) });
    expect(() =>
      evaluatePasskeyStepUp(fresh, { maxAgeSeconds: -1 }, NOW)
    ).toThrow();
    expect(() =>
      evaluatePasskeyStepUp(fresh, { maxAgeSeconds: Number.NaN }, NOW)
    ).toThrow();
  });
});

describe("requirePasskeyStepUp", () => {
  test("fails at definition time for an invalid maxAge", () => {
    expect(() => requirePasskeyStepUp({ maxAgeSeconds: -5 })).toThrow();
    expect(() =>
      requirePasskeyStepUp({ maxAgeSeconds: Number.POSITIVE_INFINITY })
    ).toThrow();
    expect(() =>
      requirePasskeyStepUp({ maxAgeSeconds: "session" })
    ).not.toThrow();
    expect(() => requirePasskeyStepUp()).not.toThrow();
  });
});
