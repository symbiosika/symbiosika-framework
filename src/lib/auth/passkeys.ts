import { eq, and, desc } from "drizzle-orm";
import { nanoid } from "nanoid";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticatorTransport,
} from "@simplewebauthn/server";
import type { Context } from "hono";
import { getDb } from "../db/db-connection";
import { users, webauthnCredentials } from "../db/db-schema";
import { _GLOBAL_SERVER_CONFIG } from "../../store";
import {
  setWebAuthnChallengePayload,
  takeWebAuthnChallengePayload,
} from "../utils/redis-cache";
import { createJwtSessionForUserId } from "./index";
import { getUserById } from "../usermanagement/user";
import { normalizeEmail } from "../utils/email";
import {
  checkPasskeyStepUp,
  markSessionPasskeyVerified,
  stepUpRequiredException,
} from "./session-auth";

const CHALLENGE_TYPE_REGISTRATION = "registration" as const;
const CHALLENGE_TYPE_AUTHENTICATION = "authentication" as const;
const CHALLENGE_TYPE_STEP_UP = "step_up" as const;

/** Freshness a passkey step-up needs before adding/deleting passkeys. */
export const PASSKEY_MANAGEMENT_STEP_UP_MAX_AGE_SECONDS = 5 * 60;

export type PasskeyConfig = {
  rpID: string;
  rpName: string;
};

/**
 * WebAuthn RP ID: hostname from public API URL only (no extra env vars).
 * Uses defineServer `baseUrl` first, then `BASE_URL` — same source as links and CORS setup.
 */
function resolveWebAuthnRpId(): string | null {
  const base =
    _GLOBAL_SERVER_CONFIG.baseUrl?.trim() || process.env.BASE_URL?.trim() || "";
  if (!base) {
    return null;
  }
  try {
    const host = new URL(base).hostname;
    return host || null;
  } catch {
    return null;
  }
}

/**
 * Passkeys use BASE_URL hostname as RP ID and `appName` as RP display name.
 * See SimpleWebAuthn passkeys guide for authenticator options.
 */
export function getPasskeyConfig(): PasskeyConfig | null {
  const rpID = resolveWebAuthnRpId();
  if (!rpID) {
    return null;
  }
  return {
    rpID,
    rpName: _GLOBAL_SERVER_CONFIG.appName,
  };
}

export function isPasskeysEnabledForLocalAuth(): boolean {
  return (
    _GLOBAL_SERVER_CONFIG.authType === "local" && getPasskeyConfig() !== null
  );
}

function uuidToUserHandleBytes(userUuid: string): Uint8Array<ArrayBuffer> {
  const hex = userUuid.replace(/-/g, "");
  return Uint8Array.from(Buffer.from(hex, "hex"));
}

/**
 * Origin for WebAuthn verification. Some same-origin POSTs omit `Origin`;
 * then use `Referer`, then public `baseUrl` / `BASE_URL` (same host as typical static login page).
 */
function resolveWebAuthnRequestOrigin(c: Context): string | null {
  const origin = c.req.header("origin");
  if (origin) {
    return origin;
  }
  const referer = c.req.header("referer");
  if (referer) {
    try {
      return new URL(referer).origin;
    } catch {
      /* ignore */
    }
  }
  try {
    const base =
      _GLOBAL_SERVER_CONFIG.baseUrl?.trim() ||
      process.env.BASE_URL?.trim() ||
      "";
    if (base) {
      const u = new URL(base);
      return `${u.protocol}//${u.host}`;
    }
  } catch {
    /* ignore */
  }
  return null;
}

function assertOriginAllowed(c: Context): string {
  const resolved = resolveWebAuthnRequestOrigin(c);
  const allowed = _GLOBAL_SERVER_CONFIG.allowedOrigins;
  if (allowed.length > 0) {
    if (!resolved || !allowed.includes(resolved)) {
      throw new Error("Origin not allowed for WebAuthn");
    }
    return resolved;
  }
  if (!resolved) {
    throw new Error(
      "Could not determine request origin (set Origin/Referer or BASE_URL)"
    );
  }
  return resolved;
}

export async function passkeyRegistrationOptions(c: Context, userId: string) {
  const cfg = getPasskeyConfig();
  if (!cfg) {
    throw new Error("Passkeys are not configured");
  }
  assertOriginAllowed(c);

  const userRows = await getDb()
    .select({
      id: users.id,
      email: users.email,
      firstname: users.firstname,
      surname: users.surname,
      emailVerified: users.emailVerified,
    })
    .from(users)
    .where(eq(users.id, userId));
  const user = userRows[0];
  if (!user) {
    throw new Error("User not found");
  }
  if (!user.emailVerified) {
    throw new Error("Email must be verified before registering a passkey");
  }

  const existing = await getDb()
    .select({
      credentialId: webauthnCredentials.credentialId,
      transports: webauthnCredentials.transports,
    })
    .from(webauthnCredentials)
    .where(eq(webauthnCredentials.userId, userId));

  const options = await generateRegistrationOptions({
    rpName: cfg.rpName,
    rpID: cfg.rpID,
    userID: uuidToUserHandleBytes(user.id),
    userName: user.email,
    userDisplayName: `${user.firstname} ${user.surname}`.trim() || user.email,
    attestationType: "none",
    authenticatorSelection: {
      residentKey: "required",
      userVerification: "preferred",
    },
    excludeCredentials: existing.map((row) => ({
      id: row.credentialId,
      type: "public-key" as const,
      transports: row.transports as AuthenticatorTransport[] | undefined,
    })),
  });

  const challengeToken = nanoid(32);
  await setWebAuthnChallengePayload(
    challengeToken,
    JSON.stringify({
      type: CHALLENGE_TYPE_REGISTRATION,
      challenge: options.challenge,
      userId: user.id,
    })
  );

  return { options, challengeToken };
}

export async function passkeyRegistrationVerify(
  c: Context,
  userId: string,
  body: {
    challengeToken: string;
    /** Full credential response from `startRegistration()` */
    credential: any;
    nickname?: string;
  }
) {
  const cfg = getPasskeyConfig();
  if (!cfg) {
    throw new Error("Passkeys are not configured");
  }
  const expectedOrigin = assertOriginAllowed(c);

  const raw = await takeWebAuthnChallengePayload(body.challengeToken);
  if (!raw) {
    throw new Error("Invalid or expired challenge");
  }
  const payload = JSON.parse(raw) as {
    type: typeof CHALLENGE_TYPE_REGISTRATION;
    challenge: string;
    userId: string;
  };
  if (
    payload.type !== CHALLENGE_TYPE_REGISTRATION ||
    payload.userId !== userId
  ) {
    throw new Error("Challenge does not match this user");
  }

  const verification = await verifyRegistrationResponse({
    response: body.credential,
    expectedChallenge: payload.challenge,
    expectedOrigin,
    expectedRPID: cfg.rpID,
    requireUserVerification: false,
  });

  if (!verification.verified || !verification.registrationInfo) {
    throw new Error("Passkey registration verification failed");
  }

  const info = verification.registrationInfo;
  const cred = info.credential;

  await getDb()
    .insert(webauthnCredentials)
    .values({
      userId,
      credentialId: cred.id,
      publicKey: Buffer.from(cred.publicKey),
      counter: cred.counter,
      transports: cred.transports as string[] | undefined,
      credentialDeviceType: info.credentialDeviceType,
      credentialBackedUp: info.credentialBackedUp,
      aaguid: info.aaguid,
      nickname: body.nickname?.trim() || null,
    });

  return { verified: true as const };
}

export async function passkeyAuthenticationOptions(
  c: Context,
  rawEmail: string
) {
  const email = normalizeEmail(rawEmail);
  const cfg = getPasskeyConfig();
  if (!cfg) {
    throw new Error("Passkeys are not configured");
  }
  assertOriginAllowed(c);

  const userRows = await getDb()
    .select({
      id: users.id,
      emailVerified: users.emailVerified,
    })
    .from(users)
    .where(eq(users.email, email));
  const user = userRows[0];
  if (!user) {
    throw new Error("User not found");
  }
  if (!user.emailVerified) {
    throw new Error("Email is not verified");
  }

  const creds = await getDb()
    .select({
      credentialId: webauthnCredentials.credentialId,
      transports: webauthnCredentials.transports,
    })
    .from(webauthnCredentials)
    .where(eq(webauthnCredentials.userId, user.id));

  if (creds.length === 0) {
    throw new Error("No passkeys registered for this account");
  }

  const options = await generateAuthenticationOptions({
    rpID: cfg.rpID,
    allowCredentials: creds.map((row) => ({
      id: row.credentialId,
      type: "public-key" as const,
      transports: row.transports as AuthenticatorTransport[] | undefined,
    })),
    userVerification: "preferred",
  });

  const challengeToken = nanoid(32);
  await setWebAuthnChallengePayload(
    challengeToken,
    JSON.stringify({
      type: CHALLENGE_TYPE_AUTHENTICATION,
      challenge: options.challenge,
      userId: user.id,
    })
  );

  return { options, challengeToken };
}

/**
 * Verify a WebAuthn assertion against one of the user's stored credentials and
 * advance its signature counter. Shared by login and step-up.
 */
async function verifyAssertionForUser(params: {
  cfg: PasskeyConfig;
  expectedOrigin: string;
  userId: string;
  expectedChallenge: string;
  credential: any;
  requireUserVerification: boolean;
}): Promise<{ userVerified: boolean }> {
  const credentialId = params.credential?.id;
  if (typeof credentialId !== "string" || credentialId === "") {
    throw new Error("Unknown credential");
  }
  const credRows = await getDb()
    .select()
    .from(webauthnCredentials)
    .where(
      and(
        eq(webauthnCredentials.userId, params.userId),
        eq(webauthnCredentials.credentialId, credentialId)
      )
    );
  const row = credRows[0];
  if (!row) {
    throw new Error("Unknown credential");
  }

  const verification = await verifyAuthenticationResponse({
    response: params.credential,
    expectedChallenge: params.expectedChallenge,
    expectedOrigin: params.expectedOrigin,
    expectedRPID: params.cfg.rpID,
    credential: {
      id: row.credentialId,
      publicKey: new Uint8Array(row.publicKey),
      counter: row.counter,
    },
    requireUserVerification: params.requireUserVerification,
  });

  if (!verification.verified) {
    throw new Error("Passkey authentication verification failed");
  }

  await getDb()
    .update(webauthnCredentials)
    .set({
      counter: verification.authenticationInfo.newCounter,
      lastUsedAt: new Date().toISOString(),
    })
    .where(eq(webauthnCredentials.id, row.id));

  return { userVerified: verification.authenticationInfo.userVerified };
}

export async function passkeyAuthenticationVerify(
  c: Context,
  body: {
    challengeToken: string;
    /** Full credential response from `startAuthentication()` */
    credential: any;
  }
) {
  const cfg = getPasskeyConfig();
  if (!cfg) {
    throw new Error("Passkeys are not configured");
  }
  const expectedOrigin = assertOriginAllowed(c);

  const raw = await takeWebAuthnChallengePayload(body.challengeToken);
  if (!raw) {
    throw new Error("Invalid or expired challenge");
  }
  const payload = JSON.parse(raw) as {
    type: typeof CHALLENGE_TYPE_AUTHENTICATION;
    challenge: string;
    userId: string;
  };
  if (payload.type !== CHALLENGE_TYPE_AUTHENTICATION) {
    throw new Error("Invalid challenge type");
  }

  const { userVerified } = await verifyAssertionForUser({
    cfg,
    expectedOrigin,
    userId: payload.userId,
    expectedChallenge: payload.challenge,
    credential: body.credential,
    requireUserVerification: false,
  });

  // The session remembers that it was opened with a passkey. Only a
  // user-verified assertion (PIN/biometrics) counts as a passkey step-up.
  const session = await createJwtSessionForUserId(payload.userId, {
    authMethod: "passkey",
    passkeyVerifiedAt: userVerified ? new Date().toISOString() : null,
  });
  const user = await getUserById(payload.userId);
  if (!user) {
    throw new Error("User not found");
  }

  return {
    token: session.token,
    expiresAt: session.expiresAt,
    user,
  };
}

/**
 * Step-up, part 1: WebAuthn request options for the signed-in user, bound to
 * the current session. User verification is required — a step-up must prove
 * the person, not just the presence of an authenticator.
 */
export async function passkeyStepUpOptions(
  c: Context,
  userId: string,
  sid: string | undefined
) {
  const cfg = getPasskeyConfig();
  if (!cfg) {
    throw new Error("Passkeys are not configured");
  }
  if (!sid) {
    // API tokens / external tokens have no session to step up.
    throw new Error("Step-up requires an interactive login session");
  }
  assertOriginAllowed(c);

  const creds = await getDb()
    .select({
      credentialId: webauthnCredentials.credentialId,
      transports: webauthnCredentials.transports,
    })
    .from(webauthnCredentials)
    .where(eq(webauthnCredentials.userId, userId));
  if (creds.length === 0) {
    throw new Error("No passkeys registered for this account");
  }

  const options = await generateAuthenticationOptions({
    rpID: cfg.rpID,
    allowCredentials: creds.map((row) => ({
      id: row.credentialId,
      type: "public-key" as const,
      transports: row.transports as AuthenticatorTransport[] | undefined,
    })),
    userVerification: "required",
  });

  const challengeToken = nanoid(32);
  await setWebAuthnChallengePayload(
    challengeToken,
    JSON.stringify({
      type: CHALLENGE_TYPE_STEP_UP,
      challenge: options.challenge,
      userId,
      sid,
    })
  );

  return { options, challengeToken };
}

/**
 * Step-up, part 2: verify the assertion and stamp `passkeyVerifiedAt` on the
 * current session. The challenge only works for the session that requested
 * it, so it cannot be replayed into another login.
 */
export async function passkeyStepUpVerify(
  c: Context,
  userId: string,
  sid: string | undefined,
  body: { challengeToken: string; credential: any }
): Promise<{ verified: true; passkeyVerifiedAt: string }> {
  const cfg = getPasskeyConfig();
  if (!cfg) {
    throw new Error("Passkeys are not configured");
  }
  if (!sid) {
    throw new Error("Step-up requires an interactive login session");
  }
  const expectedOrigin = assertOriginAllowed(c);

  // Single use: the challenge is consumed even if verification fails below.
  const raw = await takeWebAuthnChallengePayload(body.challengeToken);
  if (!raw) {
    throw new Error("Invalid or expired challenge");
  }
  const payload = JSON.parse(raw) as {
    type: string;
    challenge: string;
    userId: string;
    sid?: string;
  };
  if (
    payload.type !== CHALLENGE_TYPE_STEP_UP ||
    payload.userId !== userId ||
    payload.sid !== sid
  ) {
    throw new Error("Challenge does not match this session");
  }

  await verifyAssertionForUser({
    cfg,
    expectedOrigin,
    userId,
    expectedChallenge: payload.challenge,
    credential: body.credential,
    requireUserVerification: true,
  });

  const now = new Date();
  await markSessionPasskeyVerified(sid, userId, now);
  return { verified: true, passkeyVerifiedAt: now.toISOString() };
}

/**
 * Guard for adding/deleting passkeys (see `passkeyManagementRequiresStepUp`).
 *
 * - Adding the FIRST passkey is allowed without step-up (bootstrap — there is
 *   nothing to step up with).
 * - Adding a further passkey or deleting one needs a fresh passkey step-up.
 *   Otherwise a stolen password/magic-link session could enrol an attacker's
 *   passkey (or strip the owner's) and then pass every passkey gate.
 *
 * Throws the 403 `step_up_required` HTTPException when not satisfied.
 */
export async function assertPasskeyManagementAllowed(
  c: Context,
  userId: string,
  action: "add" | "delete"
): Promise<void> {
  if (!_GLOBAL_SERVER_CONFIG.passkeyManagementRequiresStepUp) {
    return;
  }
  if (action === "add") {
    const existing = await getDb()
      .select({ id: webauthnCredentials.id })
      .from(webauthnCredentials)
      .where(eq(webauthnCredentials.userId, userId))
      .limit(1);
    if (existing.length === 0) {
      return;
    }
  }
  const maxAgeSeconds = PASSKEY_MANAGEMENT_STEP_UP_MAX_AGE_SECONDS;
  const status = await checkPasskeyStepUp(c, { maxAgeSeconds });
  if (!status.ok) {
    throw stepUpRequiredException(status.reason, maxAgeSeconds);
  }
}

export async function listPasskeysForUser(userId: string) {
  return getDb()
    .select({
      id: webauthnCredentials.id,
      credentialId: webauthnCredentials.credentialId,
      nickname: webauthnCredentials.nickname,
      credentialDeviceType: webauthnCredentials.credentialDeviceType,
      credentialBackedUp: webauthnCredentials.credentialBackedUp,
      createdAt: webauthnCredentials.createdAt,
      lastUsedAt: webauthnCredentials.lastUsedAt,
    })
    .from(webauthnCredentials)
    .where(eq(webauthnCredentials.userId, userId))
    .orderBy(desc(webauthnCredentials.createdAt));
}

export async function deletePasskeyForUser(
  userId: string,
  passkeyRowId: string
) {
  const deleted = await getDb()
    .delete(webauthnCredentials)
    .where(
      and(
        eq(webauthnCredentials.id, passkeyRowId),
        eq(webauthnCredentials.userId, userId)
      )
    )
    .returning({ id: webauthnCredentials.id });
  if (!deleted[0]) {
    throw new Error("Passkey not found");
  }
}
