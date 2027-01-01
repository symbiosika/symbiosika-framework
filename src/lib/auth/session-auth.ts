/**
 * Authentication context of a login session: HOW the user logged in and WHEN
 * they last proved possession of a passkey — the basis for step-up checks.
 *
 * Stored on the `sessions` row, not in the JWT:
 *  - a step-up must take effect immediately, without re-issuing the token;
 *  - the auth cookie is HttpOnly, so the UI reads this via `GET /user` anyway;
 *  - one source of truth that cannot drift from a token still in circulation.
 *
 * Tokens without a session (API tokens, server connections, external
 * auth0/hanko tokens) have no auth context and never pass a step-up check.
 */
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { and, eq } from "drizzle-orm";
import { getDb } from "../db/db-connection";
import { sessions } from "../db/db-schema";
import { _GLOBAL_SERVER_CONFIG } from "../../store";
import log from "../log";

/**
 * How a session was established. `unknown` covers sessions created before this
 * was recorded and custom app code that does not pass a method.
 */
export const SESSION_AUTH_METHODS = [
  "password",
  "passkey",
  "email_link", // magic link, e-mail verification link, invitation link
  "email_code", // e-mail OTP
  "oauth", // social login (Google, Microsoft, GitHub)
  "impersonation",
  "unknown",
] as const;
export type SessionAuthMethod = (typeof SESSION_AUTH_METHODS)[number];

export const isSessionAuthMethod = (v: unknown): v is SessionAuthMethod =>
  typeof v === "string" &&
  (SESSION_AUTH_METHODS as readonly string[]).includes(v);

/** Auth fields written when a session row is created. */
export type SessionAuthInit = {
  authMethod: SessionAuthMethod;
  /** ISO string; defaults to now. Kept on refresh, so it marks the real login. */
  authenticatedAt?: string;
  /** ISO string of a user-verified passkey assertion, if any. */
  passkeyVerifiedAt?: string | null;
};

export type SessionAuthContext = {
  method: SessionAuthMethod;
  authenticatedAt: string | null;
  passkeyVerifiedAt: string | null;
};

/** Default freshness window for `requirePasskeyStepUp`: 10 minutes. */
export const DEFAULT_PASSKEY_STEP_UP_MAX_AGE_SECONDS = 10 * 60;

/** Error code in the 403 body, so clients can start the step-up flow. */
export const STEP_UP_REQUIRED_ERROR = "step_up_required" as const;

/**
 * Timestamps are `timestamp without time zone` and written as UTC
 * (`toISOString()`). Read them back as UTC regardless of the server's TZ.
 */
export const parseUtcTimestamp = (value: string | null | undefined) => {
  if (!value) return null;
  const hasZone = /([zZ]|[+-]\d{2}(:?\d{2})?)$/.test(value);
  const d = new Date(hasZone ? value : value.replace(" ", "T") + "Z");
  return Number.isNaN(d.getTime()) ? null : d;
};

const toIso = (value: string | null | undefined) =>
  parseUtcTimestamp(value)?.toISOString() ?? null;

/**
 * Auth context of a session. Returns null if the session does not exist or
 * belongs to a different user (defence in depth — never trust the sid alone).
 */
export const getSessionAuthContext = async (
  sid: string,
  userId: string
): Promise<SessionAuthContext | null> => {
  const [row] = await getDb()
    .select({
      authMethod: sessions.authMethod,
      authenticatedAt: sessions.authenticatedAt,
      passkeyVerifiedAt: sessions.passkeyVerifiedAt,
      expires: sessions.expires,
    })
    .from(sessions)
    .where(and(eq(sessions.sessionToken, sid), eq(sessions.userId, userId)));
  if (!row) return null;

  const expires = parseUtcTimestamp(row.expires);
  if (!expires || expires.getTime() <= Date.now()) return null;

  return {
    method: isSessionAuthMethod(row.authMethod) ? row.authMethod : "unknown",
    authenticatedAt: toIso(row.authenticatedAt),
    passkeyVerifiedAt: toIso(row.passkeyVerifiedAt),
  };
};

/** Auth context of the current request's session, or null (no session). */
export const getRequestSessionAuthContext = async (
  c: Context
): Promise<SessionAuthContext | null> => {
  const sid: string | undefined = c.get("sessionId");
  const userId: string | undefined = c.get("usersId");
  if (!sid || !userId) return null;
  return getSessionAuthContext(sid, userId);
};

/**
 * Record a successful, user-verified passkey assertion on a session.
 * Throws if the session does not exist or is not the user's.
 */
export const markSessionPasskeyVerified = async (
  sid: string,
  userId: string,
  at: Date = new Date()
): Promise<void> => {
  const updated = await getDb()
    .update(sessions)
    .set({ passkeyVerifiedAt: at.toISOString() })
    .where(and(eq(sessions.sessionToken, sid), eq(sessions.userId, userId)))
    .returning({ sid: sessions.sessionToken });
  if (!updated[0]) {
    throw new Error("Session not found");
  }
};

export type PasskeyStepUpOptions = {
  /**
   * How recent the passkey verification must be, in seconds.
   * `"session"`: any verification within the current session counts (e.g. the
   * user logged in with a passkey hours ago). Default: 10 minutes.
   */
  maxAgeSeconds?: number | "session";
};

export type PasskeyStepUpStatus =
  | { ok: true; verifiedAt: Date }
  | {
      ok: false;
      reason:
        | "no_session" // API/external token, or session gone
        | "impersonation"
        | "not_verified" // no passkey verification in this session
        | "expired"; // verification older than maxAge
    };

/** Evaluate the step-up state of a session without throwing. */
export const evaluatePasskeyStepUp = (
  ctx: SessionAuthContext | null,
  options: PasskeyStepUpOptions & { impersonated?: boolean } = {},
  now: number = Date.now()
): PasskeyStepUpStatus => {
  if (options.impersonated) return { ok: false, reason: "impersonation" };
  if (!ctx) return { ok: false, reason: "no_session" };
  // An impersonation session never carries the owner's passkey proof, even if
  // the column were somehow set.
  if (ctx.method === "impersonation") {
    return { ok: false, reason: "impersonation" };
  }
  const verifiedAt = parseUtcTimestamp(ctx.passkeyVerifiedAt);
  if (!verifiedAt) return { ok: false, reason: "not_verified" };

  const maxAge =
    options.maxAgeSeconds ?? DEFAULT_PASSKEY_STEP_UP_MAX_AGE_SECONDS;
  if (maxAge !== "session") {
    if (!Number.isFinite(maxAge) || maxAge < 0) {
      throw new Error("maxAgeSeconds must be a non-negative number");
    }
    const ageMs = now - verifiedAt.getTime();
    // A timestamp from the future (clock skew, tampering) is not trusted.
    if (ageMs < -60_000 || ageMs > maxAge * 1000) {
      return { ok: false, reason: "expired" };
    }
  }
  return { ok: true, verifiedAt };
};

/** Check the current request; returns the status instead of throwing. */
export const checkPasskeyStepUp = async (
  c: Context,
  options: PasskeyStepUpOptions = {}
): Promise<PasskeyStepUpStatus> => {
  const impersonated = !!c.get("actor");
  if (impersonated) return { ok: false, reason: "impersonation" };
  const ctx = await getRequestSessionAuthContext(c);
  return evaluatePasskeyStepUp(ctx, options);
};

/** 403 response clients can recognise to start `/user/passkey/step-up/*`. */
export const stepUpRequiredException = (
  reason: Exclude<PasskeyStepUpStatus, { ok: true }>["reason"],
  maxAgeSeconds: number | "session"
) =>
  new HTTPException(403, {
    res: new Response(
      JSON.stringify({
        error: STEP_UP_REQUIRED_ERROR,
        message: "A recent passkey verification is required",
        method: "passkey",
        reason,
        maxAgeSeconds,
      }),
      {
        status: 403,
        headers: { "Content-Type": "application/json" },
      }
    ),
  });

/**
 * Freshness for critical one-off actions (passkey management, granting admin
 * roles): the proof must be from the last 5 minutes.
 */
export const CRITICAL_ACTION_STEP_UP_MAX_AGE_SECONDS = 5 * 60;

/**
 * Throw the 403 `step_up_required` unless the current session carries a fresh
 * enough passkey proof. For checks inside a handler, e.g. when only some
 * request bodies are critical. Defaults to the critical-action window.
 */
export const assertPasskeyStepUp = async (
  c: Context,
  options: PasskeyStepUpOptions = {
    maxAgeSeconds: CRITICAL_ACTION_STEP_UP_MAX_AGE_SECONDS,
  }
): Promise<void> => {
  const maxAgeSeconds =
    options.maxAgeSeconds ?? DEFAULT_PASSKEY_STEP_UP_MAX_AGE_SECONDS;
  const status = await checkPasskeyStepUp(c, { maxAgeSeconds });
  if (!status.ok) {
    throw stepUpRequiredException(status.reason, maxAgeSeconds);
  }
};

/**
 * Does passkey management (adding a further passkey, deleting one) need a
 * step-up for this user? Resolves `passkeyManagementRequiresStepUp`, which is
 * either a boolean or a per-user predicate.
 */
export const isPasskeyManagementProtectedFor = async (
  c: Context,
  userId: string
): Promise<boolean> => {
  const rule = _GLOBAL_SERVER_CONFIG.passkeyManagementRequiresStepUp;
  if (typeof rule === "function") {
    return (await rule(c, userId)) === true;
  }
  return rule === true;
};

/**
 * Guard for privileged tenant actions (granting admin/owner, changing roles,
 * deleting the tenant) when `privilegedTenantActionsRequireStepUp` is on.
 * Call it in the handler before the action, outside any try/catch that would
 * swallow the 403.
 */
export const assertPrivilegedTenantActionStepUp = async (
  c: Context
): Promise<void> => {
  if (!_GLOBAL_SERVER_CONFIG.privilegedTenantActionsRequireStepUp) return;
  await assertPasskeyStepUp(c, {
    maxAgeSeconds: CRITICAL_ACTION_STEP_UP_MAX_AGE_SECONDS,
  });
};

let unprotectedManagementWarned = false;

/**
 * Tests only: forget that the warning below was already logged. The flag is
 * per process, so in a large test run another suite may have triggered it.
 */
export const resetPasskeyManagementWarningForTests = () => {
  unprotectedManagementWarned = false;
};

/**
 * A passkey gate is only as strong as the way passkeys get enrolled. Checked
 * on use (not at route definition, which may run before `defineServer()` has
 * applied the config) and logged once per process.
 */
const warnIfPasskeyManagementUnprotected = () => {
  if (
    unprotectedManagementWarned ||
    _GLOBAL_SERVER_CONFIG.passkeyManagementRequiresStepUp
  ) {
    return;
  }
  unprotectedManagementWarned = true;
  log.info(
    "[auth] WARNING: requirePasskeyStepUp is in use, but " +
      "passkeyManagementRequiresStepUp is off — a password or magic-link " +
      "session can enrol its own passkey and pass every passkey gate. " +
      "Set passkeyManagementRequiresStepUp: true in defineServer()."
  );
};

/**
 * HONO Middleware: require a recent, user-verified passkey assertion in the
 * current session. Must run after the auth middleware.
 *
 * Answers 403 `{ error: "step_up_required", reason, maxAgeSeconds }`; the
 * client then runs `POST /user/passkey/step-up/options` + `/verify` and
 * retries. Never satisfiable with API tokens, external tokens or during
 * impersonation.
 *
 *   app.post("/billing/payout", authAndSetUsersInfo,
 *     requirePasskeyStepUp({ maxAgeSeconds: 300 }), handler)
 */
export const requirePasskeyStepUp = (options: PasskeyStepUpOptions = {}) => {
  const maxAgeSeconds =
    options.maxAgeSeconds ?? DEFAULT_PASSKEY_STEP_UP_MAX_AGE_SECONDS;
  // Fail at route definition, not on the first request.
  if (
    maxAgeSeconds !== "session" &&
    (!Number.isFinite(maxAgeSeconds) || maxAgeSeconds < 0)
  ) {
    throw new Error("maxAgeSeconds must be a non-negative number");
  }

  return async (c: Context, next: Function) => {
    warnIfPasskeyManagementUnprotected();
    const status = await checkPasskeyStepUp(c, { maxAgeSeconds });
    if (!status.ok) {
      throw stepUpRequiredException(status.reason, maxAgeSeconds);
    }
    await next();
  };
};
