/**
 * End-to-end tests for session auth context + passkey step-up.
 *
 * Uses a software WebAuthn authenticator (P-256, real signatures), so the
 * assertions run through the actual @simplewebauthn verification — nothing
 * about the cryptographic check is mocked.
 */
import {
  describe,
  test,
  expect,
  beforeAll,
  afterAll,
  afterEach,
  spyOn,
} from "bun:test";
import crypto from "node:crypto";
import { Hono } from "hono";
import { and, eq, inArray } from "drizzle-orm";
import jwtlib from "jsonwebtoken";
import { isoBase64URL, isoCBOR } from "@simplewebauthn/server/helpers";
import type {
  SFContextVariables,
  SymbiosikaFrameworkHonoApp,
} from "../../types";
import {
  initTests,
  TEST_ADMIN_USER,
  TEST_ORG1_USER_1,
  TEST_ORG1_USER_2,
  TEST_ORG1_USER_3,
  TEST_ORGANISATION_1,
  TEST_PASSWORD,
} from "../../test/init.test";
import { _GLOBAL_SERVER_CONFIG } from "../../store";
import { getDb } from "../db/db-connection";
import {
  sessions,
  tenantInvitations,
  tenantMembers,
  users,
  webauthnCredentials,
} from "../db/db-schema";
import { authAndSetUsersInfo } from "../utils/hono-middlewares";
import { defineSecuredUserRoutes } from "../../routes/user/protected";
import defineTenantRoutes from "../../routes/tenant";
import { generateJwt, generateUserSessionJwt, LocalAuth } from "./index";
import { createImpersonationSession } from "./impersonation";
import {
  passkeyAuthenticationOptions,
  passkeyAuthenticationVerify,
} from "./passkeys";
import {
  requirePasskeyStepUp,
  resetPasskeyManagementWarningForTests,
} from "./session-auth";
import { isSessionValid } from "./sessions";
import log from "../log";

const ORIGIN = "http://localhost:3100";
const RP_ID = "localhost";

/* ── Software authenticator ──────────────────────────────────────────────── */

const sha256 = (data: Uint8Array | string) =>
  new Uint8Array(crypto.createHash("sha256").update(data).digest());

const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

class SoftAuthenticator {
  readonly credentialId = isoBase64URL.fromBuffer(
    new Uint8Array(crypto.randomBytes(16))
  );
  private readonly keys = crypto.generateKeyPairSync("ec", {
    namedCurve: "P-256",
  });
  private counter = 0;

  /** COSE_Key (EC2, ES256) as stored in webauthn_credentials.public_key */
  coseKey(): Uint8Array {
    const jwk = this.keys.publicKey.export({ format: "jwk" });
    return isoCBOR.encode(
      new Map<number, number | Uint8Array>([
        [1, 2], // kty: EC2
        [3, -7], // alg: ES256
        [-1, 1], // crv: P-256
        [-2, isoBase64URL.toBuffer(jwk.x!)],
        [-3, isoBase64URL.toBuffer(jwk.y!)],
      ])
    );
  }

  async register(userId: string) {
    await getDb()
      .insert(webauthnCredentials)
      .values({
        userId,
        credentialId: this.credentialId,
        publicKey: Buffer.from(this.coseKey()),
        counter: 0,
        transports: ["internal"],
      });
  }

  /** navigator.credentials.get() result for the given options. */
  assert(
    challenge: string,
    opts: { userVerified?: boolean; origin?: string } = {}
  ) {
    // Copy into a plain ArrayBuffer-backed array (strict consumers type
    // TextEncoder output as Uint8Array<ArrayBufferLike>).
    const clientDataJSON = new Uint8Array(
      new TextEncoder().encode(
        JSON.stringify({
          type: "webauthn.get",
          challenge,
          origin: opts.origin ?? ORIGIN,
          crossOrigin: false,
        })
      )
    );
    this.counter += 1;
    const flags = 0x01 | (opts.userVerified === false ? 0 : 0x04); // UP | UV
    const counter = new Uint8Array(4);
    new DataView(counter.buffer).setUint32(0, this.counter);
    const authenticatorData = concat(
      sha256(RP_ID),
      new Uint8Array([flags]),
      counter
    );
    const signature = crypto.sign(
      "sha256",
      concat(authenticatorData, sha256(clientDataJSON)),
      this.keys.privateKey
    );
    return {
      id: this.credentialId,
      rawId: this.credentialId,
      type: "public-key",
      response: {
        clientDataJSON: isoBase64URL.fromBuffer(clientDataJSON),
        authenticatorData: isoBase64URL.fromBuffer(authenticatorData),
        signature: isoBase64URL.fromBuffer(new Uint8Array(signature)),
      },
      clientExtensionResults: {},
    };
  }
}

/* ── Test app ────────────────────────────────────────────────────────────── */

const app: SymbiosikaFrameworkHonoApp = new Hono<{
  Variables: SFContextVariables;
}>();
defineSecuredUserRoutes(app, "/api");
defineTenantRoutes(app, "/api");
app.post(
  "/gated",
  authAndSetUsersInfo,
  requirePasskeyStepUp({ maxAgeSeconds: 300 }),
  (c) => c.json({ ok: true })
);
app.post(
  "/gated-session",
  authAndSetUsersInfo,
  requirePasskeyStepUp({ maxAgeSeconds: "session" }),
  (c) => c.json({ ok: true })
);
// Public passkey login, as the public user routes do it.
app.post("/login/options", async (c) => {
  const { email } = await c.req.json();
  return c.json(await passkeyAuthenticationOptions(c, email));
});
app.post("/login/verify", async (c) => {
  try {
    const r = await passkeyAuthenticationVerify(c, await c.req.json());
    return c.json({ token: r.token });
  } catch (err) {
    return c.json({ error: String(err) }, 400);
  }
});

const call = async (
  method: string,
  path: string,
  token?: string,
  body?: unknown
) => {
  const headers: Record<string, string> = { Origin: ORIGIN };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await app.request(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, json, text };
};

const sidOf = (token: string) => (jwtlib.decode(token) as any).sid as string;

const sessionUser = (u: typeof TEST_ORG1_USER_2) => ({
  id: u.id,
  email: u.email,
  firstname: u.firstname,
  surname: u.surname,
});

/** A stateless service token (like a resolved API token): no session. */
const serviceToken = async () =>
  (
    await generateJwt(sessionUser(withPasskey), 600, {
      apiToken: true,
      scopes: ["all"],
    })
  ).token;

/** Password login of a test user. */
const passwordLogin = async (u: typeof TEST_ORG1_USER_2) =>
  (await LocalAuth.login(u.email, TEST_PASSWORD, false)).token;

/** Runs the step-up endpoints with the given authenticator. */
const stepUp = async (
  token: string,
  authenticator: SoftAuthenticator,
  opts: { userVerified?: boolean } = {}
) => {
  const o = await call("POST", "/api/user/passkey/step-up/options", token, {});
  expect(o.status).toBe(200);
  expect(o.json.options.userVerification).toBe("required");
  return call("POST", "/api/user/passkey/step-up/verify", token, {
    challengeToken: o.json.challengeToken,
    credential: authenticator.assert(o.json.options.challenge, opts),
  });
};

const setPasskeyVerifiedAt = (token: string, at: Date | null) =>
  getDb()
    .update(sessions)
    .set({ passkeyVerifiedAt: at ? at.toISOString() : null })
    .where(eq(sessions.sessionToken, sidOf(token)));

/* ── Tests ───────────────────────────────────────────────────────────────── */

// USER_2 has a passkey, USER_3 has none.
const withPasskey = TEST_ORG1_USER_2;
const withoutPasskey = TEST_ORG1_USER_3;
let authenticator: SoftAuthenticator;

const saved = {
  baseUrl: _GLOBAL_SERVER_CONFIG.baseUrl,
  authType: _GLOBAL_SERVER_CONFIG.authType,
  allowedOrigins: _GLOBAL_SERVER_CONFIG.allowedOrigins,
  disablePasswordLogin: _GLOBAL_SERVER_CONFIG.disablePasswordLogin,
  passkeyManagementRequiresStepUp:
    _GLOBAL_SERVER_CONFIG.passkeyManagementRequiresStepUp,
  privilegedTenantActionsRequireStepUp:
    _GLOBAL_SERVER_CONFIG.privilegedTenantActionsRequireStepUp,
};

const clearPasskeys = () =>
  getDb()
    .delete(webauthnCredentials)
    .where(
      inArray(webauthnCredentials.userId, [withPasskey.id, withoutPasskey.id])
    );

beforeAll(async () => {
  await initTests();
  _GLOBAL_SERVER_CONFIG.baseUrl = ORIGIN;
  _GLOBAL_SERVER_CONFIG.authType = "local";
  _GLOBAL_SERVER_CONFIG.allowedOrigins = [];
  _GLOBAL_SERVER_CONFIG.disablePasswordLogin = false;
  _GLOBAL_SERVER_CONFIG.passkeyManagementRequiresStepUp = true;
  // Other suites may have changed these users; make them loginable again.
  await getDb()
    .update(users)
    .set({ emailVerified: true })
    .where(inArray(users.id, [withPasskey.id, withoutPasskey.id]));
  await clearPasskeys();
  authenticator = new SoftAuthenticator();
  await authenticator.register(withPasskey.id);
});

afterAll(async () => {
  await clearPasskeys();
  Object.assign(_GLOBAL_SERVER_CONFIG, saved);
});

describe("session auth context", () => {
  test("a password login is recorded as such, without passkey proof", async () => {
    const token = await passwordLogin(withPasskey);
    const me = await call("GET", "/api/user/me", token);
    expect(me.status).toBe(200);
    expect(me.json.sessionAuth.method).toBe("password");
    expect(me.json.sessionAuth.passkeyVerifiedAt).toBeNull();
    const authAt = Date.parse(me.json.sessionAuth.authenticatedAt);
    expect(Math.abs(Date.now() - authAt)).toBeLessThan(60_000);
  });

  test("a user-verified passkey login carries the passkey proof", async () => {
    const o = await call("POST", "/login/options", undefined, {
      email: withPasskey.email,
    });
    expect(o.status).toBe(200);
    const v = await call("POST", "/login/verify", undefined, {
      challengeToken: o.json.challengeToken,
      credential: authenticator.assert(o.json.options.challenge),
    });
    expect(v.status).toBe(200);

    const me = await call("GET", "/api/user/me", v.json.token);
    expect(me.json.sessionAuth.method).toBe("passkey");
    expect(me.json.sessionAuth.passkeyVerifiedAt).not.toBeNull();
    expect((await call("POST", "/gated", v.json.token)).status).toBe(200);
  });

  test("a passkey login without user verification is no step-up", async () => {
    const o = await call("POST", "/login/options", undefined, {
      email: withPasskey.email,
    });
    const v = await call("POST", "/login/verify", undefined, {
      challengeToken: o.json.challengeToken,
      credential: authenticator.assert(o.json.options.challenge, {
        userVerified: false,
      }),
    });
    expect(v.status).toBe(200);
    const me = await call("GET", "/api/user/me", v.json.token);
    expect(me.json.sessionAuth.method).toBe("passkey");
    expect(me.json.sessionAuth.passkeyVerifiedAt).toBeNull();
    expect((await call("POST", "/gated", v.json.token)).status).toBe(403);
  });

  test("a session created without a method is 'unknown'", async () => {
    const { token } = await generateUserSessionJwt(sessionUser(withPasskey));
    const me = await call("GET", "/api/user/me", token);
    expect(me.json.sessionAuth.method).toBe("unknown");
  });

  test("impersonation is recorded as impersonation, even if a method is passed", async () => {
    const { token } = await generateUserSessionJwt(
      sessionUser(withPasskey),
      undefined,
      { act: { sub: TEST_ADMIN_USER.id, email: TEST_ADMIN_USER.email } },
      {
        auth: {
          authMethod: "passkey",
          passkeyVerifiedAt: new Date().toISOString(),
        },
      }
    );
    const me = await call("GET", "/api/user/me", token);
    expect(me.json.sessionAuth.method).toBe("impersonation");
    expect(me.json.sessionAuth.passkeyVerifiedAt).toBeNull();
  });

  test("a token without a session has no auth context", async () => {
    const token = await serviceToken();
    const me = await call("GET", "/api/user/me", token);
    expect(me.status).toBe(200);
    expect(me.json.sessionAuth).toBeNull();
  });
});

describe("requirePasskeyStepUp", () => {
  test("blocks a password session with a machine-readable 403", async () => {
    const token = await passwordLogin(withPasskey);
    const r = await call("POST", "/gated", token);
    expect(r.status).toBe(403);
    expect(r.json).toMatchObject({
      error: "step_up_required",
      method: "passkey",
      reason: "not_verified",
      maxAgeSeconds: 300,
    });
  });

  test("step-up unlocks the gate for this session only", async () => {
    const token = await passwordLogin(withPasskey);
    const other = await passwordLogin(withPasskey);

    const v = await stepUp(token, authenticator);
    expect(v.status).toBe(200);
    expect(v.json.verified).toBe(true);

    expect((await call("POST", "/gated", token)).status).toBe(200);
    // The session keeps its login method; only the passkey proof is added.
    const me = await call("GET", "/api/user/me", token);
    expect(me.json.sessionAuth.method).toBe("password");
    expect(me.json.sessionAuth.passkeyVerifiedAt).toBe(
      v.json.passkeyVerifiedAt
    );
    // Another session of the same user is not stepped up.
    expect((await call("POST", "/gated", other)).status).toBe(403);
  });

  test("an old verification expires; 'session' mode still accepts it", async () => {
    const token = await passwordLogin(withPasskey);
    expect((await stepUp(token, authenticator)).status).toBe(200);
    await setPasskeyVerifiedAt(token, new Date(Date.now() - 20 * 60_000));

    const r = await call("POST", "/gated", token);
    expect(r.status).toBe(403);
    expect(r.json.reason).toBe("expired");
    expect((await call("POST", "/gated-session", token)).status).toBe(200);
  });

  test("tokens without a session can never pass", async () => {
    const token = await serviceToken();
    const r = await call("POST", "/gated", token);
    expect(r.status).toBe(403);
    expect(r.json.reason).toBe("no_session");
    // ...and cannot start a step-up either.
    const o = await call(
      "POST",
      "/api/user/passkey/step-up/options",
      token,
      {}
    );
    expect(o.status).toBe(400);
  });

  test("impersonation can neither pass nor step up", async () => {
    const { token } = await createImpersonationSession({
      targetUserId: withPasskey.id,
      actor: { id: TEST_ADMIN_USER.id, email: TEST_ADMIN_USER.email },
    });
    // Even with the column forced, the gate stays closed.
    await setPasskeyVerifiedAt(token, new Date());
    const r = await call("POST", "/gated", token);
    expect(r.status).toBe(403);
    expect(r.json.reason).toBe("impersonation");
    const o = await call(
      "POST",
      "/api/user/passkey/step-up/options",
      token,
      {}
    );
    expect(o.status).toBe(403);
  });

  test("a revoked session fails at authentication", async () => {
    const token = await passwordLogin(withPasskey);
    expect((await stepUp(token, authenticator)).status).toBe(200);
    await getDb()
      .delete(sessions)
      .where(eq(sessions.sessionToken, sidOf(token)));
    // Session gone → whatever the middleware says, the gate must not open.
    expect((await call("POST", "/gated", token)).status).not.toBe(200);
  });
});

describe("step-up endpoints", () => {
  test("user verification is mandatory", async () => {
    const token = await passwordLogin(withPasskey);
    const v = await stepUp(token, authenticator, { userVerified: false });
    expect(v.status).toBe(400);
    expect((await call("POST", "/gated", token)).status).toBe(403);
  });

  test("a challenge is single-use", async () => {
    const token = await passwordLogin(withPasskey);
    const o = await call(
      "POST",
      "/api/user/passkey/step-up/options",
      token,
      {}
    );
    const credential = authenticator.assert(o.json.options.challenge);
    const body = { challengeToken: o.json.challengeToken, credential };
    const first = await call(
      "POST",
      "/api/user/passkey/step-up/verify",
      token,
      body
    );
    expect(first.status).toBe(200);
    const replay = await call(
      "POST",
      "/api/user/passkey/step-up/verify",
      token,
      body
    );
    expect(replay.status).toBe(400);
  });

  test("a challenge is bound to the session that requested it", async () => {
    const tokenA = await passwordLogin(withPasskey);
    const tokenB = await passwordLogin(withPasskey);
    const o = await call(
      "POST",
      "/api/user/passkey/step-up/options",
      tokenA,
      {}
    );
    const v = await call("POST", "/api/user/passkey/step-up/verify", tokenB, {
      challengeToken: o.json.challengeToken,
      credential: authenticator.assert(o.json.options.challenge),
    });
    expect(v.status).toBe(400);
    expect((await call("POST", "/gated", tokenA)).status).toBe(403);
    expect((await call("POST", "/gated", tokenB)).status).toBe(403);
  });

  test("a login challenge cannot be used for step-up", async () => {
    const token = await passwordLogin(withPasskey);
    const o = await call("POST", "/login/options", undefined, {
      email: withPasskey.email,
    });
    const v = await call("POST", "/api/user/passkey/step-up/verify", token, {
      challengeToken: o.json.challengeToken,
      credential: authenticator.assert(o.json.options.challenge),
    });
    expect(v.status).toBe(400);
  });

  test("another user's passkey does not step up my session", async () => {
    const token = await passwordLogin(withoutPasskey);
    // USER_3 has no passkey → no options at all.
    const o = await call(
      "POST",
      "/api/user/passkey/step-up/options",
      token,
      {}
    );
    expect(o.status).toBe(400);

    // USER_3 gets a passkey of their own, then tries to answer their
    // challenge with USER_2's authenticator.
    const ownKey = new SoftAuthenticator();
    await ownKey.register(withoutPasskey.id);
    const o2 = await call(
      "POST",
      "/api/user/passkey/step-up/options",
      token,
      {}
    );
    expect(o2.status).toBe(200);
    const v = await call("POST", "/api/user/passkey/step-up/verify", token, {
      challengeToken: o2.json.challengeToken,
      credential: authenticator.assert(o2.json.options.challenge),
    });
    expect(v.status).toBe(400);
    await getDb()
      .delete(webauthnCredentials)
      .where(eq(webauthnCredentials.userId, withoutPasskey.id));
  });

  test("a wrong origin is rejected", async () => {
    const token = await passwordLogin(withPasskey);
    const o = await call(
      "POST",
      "/api/user/passkey/step-up/options",
      token,
      {}
    );
    const v = await call("POST", "/api/user/passkey/step-up/verify", token, {
      challengeToken: o.json.challengeToken,
      credential: authenticator.assert(o.json.options.challenge, {
        origin: "https://evil.example",
      }),
    });
    expect(v.status).toBe(400);
  });
});

describe("token refresh", () => {
  test("keeps method, login time and passkey proof; revokes the old session", async () => {
    const token = await passwordLogin(withPasskey);
    expect((await stepUp(token, authenticator)).status).toBe(200);
    const before = (await call("GET", "/api/user/me", token)).json.sessionAuth;

    const r = await call("GET", "/api/user/refresh-token", token);
    expect(r.status).toBe(200);
    const after = (await call("GET", "/api/user/me", r.json.token)).json
      .sessionAuth;
    expect(after).toEqual(before);
    expect((await call("POST", "/gated", r.json.token)).status).toBe(200);
    expect(await isSessionValid(sidOf(token))).toBe(false);
  });

  test("does not invent a passkey proof", async () => {
    const token = await passwordLogin(withPasskey);
    const r = await call("GET", "/api/user/refresh-token", token);
    const after = (await call("GET", "/api/user/me", r.json.token)).json
      .sessionAuth;
    expect(after.method).toBe("password");
    expect(after.passkeyVerifiedAt).toBeNull();
  });

  test("a token without a session refreshes to 'unknown'", async () => {
    const r = await LocalAuth.refreshToken(withPasskey.id, undefined);
    const me = await call("GET", "/api/user/me", r.token);
    expect(me.json.sessionAuth.method).toBe("unknown");
    expect(me.json.sessionAuth.passkeyVerifiedAt).toBeNull();
  });

  test("a sid of another user is not carried over", async () => {
    const victim = await passwordLogin(withPasskey);
    expect((await stepUp(victim, authenticator)).status).toBe(200);
    const r = await LocalAuth.refreshToken(withoutPasskey.id, sidOf(victim));
    const me = await call("GET", "/api/user/me", r.token);
    expect(me.json.sessionAuth.method).toBe("unknown");
    expect(me.json.sessionAuth.passkeyVerifiedAt).toBeNull();
  });
});

describe("passkey management", () => {
  afterEach(() => {
    _GLOBAL_SERVER_CONFIG.passkeyManagementRequiresStepUp = true;
  });

  test("the first passkey can be added without step-up", async () => {
    const token = await passwordLogin(withoutPasskey);
    const r = await call(
      "POST",
      "/api/user/passkey/registration/options",
      token,
      {}
    );
    expect(r.status).toBe(200);
  });

  test("adding a further passkey needs a step-up", async () => {
    const token = await passwordLogin(withPasskey);
    const blocked = await call(
      "POST",
      "/api/user/passkey/registration/options",
      token,
      {}
    );
    expect(blocked.status).toBe(403);
    expect(blocked.json.error).toBe("step_up_required");
    // The verify step is guarded too, not only the options.
    const verify = await call(
      "POST",
      "/api/user/passkey/registration/verify",
      token,
      { challengeToken: "x", credential: {} }
    );
    expect(verify.status).toBe(403);

    expect((await stepUp(token, authenticator)).status).toBe(200);
    const allowed = await call(
      "POST",
      "/api/user/passkey/registration/options",
      token,
      {}
    );
    expect(allowed.status).toBe(200);
  });

  test("deleting a passkey needs a fresh step-up", async () => {
    const extra = new SoftAuthenticator();
    await extra.register(withPasskey.id);
    const [row] = await getDb()
      .select({ id: webauthnCredentials.id })
      .from(webauthnCredentials)
      .where(eq(webauthnCredentials.credentialId, extra.credentialId));

    const token = await passwordLogin(withPasskey);
    const path = `/api/user/passkeys/${row!.id}`;
    expect((await call("DELETE", path, token)).status).toBe(403);

    // Older than the 5-minute management window → still blocked.
    expect((await stepUp(token, authenticator)).status).toBe(200);
    await setPasskeyVerifiedAt(token, new Date(Date.now() - 6 * 60_000));
    expect((await call("DELETE", path, token)).status).toBe(403);

    expect((await stepUp(token, authenticator)).status).toBe(200);
    expect((await call("DELETE", path, token)).status).toBe(200);
  });

  test("a passkey gate warns once while management is unprotected", async () => {
    resetPasskeyManagementWarningForTests();
    const spy = spyOn(log, "info");
    try {
      const token = await passwordLogin(withPasskey);
      const warnings = () =>
        spy.mock.calls.filter((args) =>
          String(args[0]).includes("passkeyManagementRequiresStepUp is off")
        ).length;

      _GLOBAL_SERVER_CONFIG.passkeyManagementRequiresStepUp = true;
      await call("POST", "/gated", token);
      expect(warnings()).toBe(0);

      _GLOBAL_SERVER_CONFIG.passkeyManagementRequiresStepUp = false;
      await call("POST", "/gated", token);
      await call("POST", "/gated", token);
      expect(warnings()).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  test("a predicate limits the guard to some users", async () => {
    const token = await passwordLogin(withPasskey);
    const options = () =>
      call("POST", "/api/user/passkey/registration/options", token, {});

    // Not protected for this user: managing passkeys needs no step-up.
    _GLOBAL_SERVER_CONFIG.passkeyManagementRequiresStepUp = (_c, userId) =>
      userId !== withPasskey.id;
    expect((await options()).status).toBe(200);

    // Protected (async predicate): step-up required.
    _GLOBAL_SERVER_CONFIG.passkeyManagementRequiresStepUp = async (
      _c,
      userId
    ) => userId === withPasskey.id;
    const blocked = await options();
    expect(blocked.status).toBe(403);
    expect(blocked.json.error).toBe("step_up_required");
  });

  test("the guard can be switched off", async () => {
    _GLOBAL_SERVER_CONFIG.passkeyManagementRequiresStepUp = false;
    const token = await passwordLogin(withPasskey);
    const r = await call(
      "POST",
      "/api/user/passkey/registration/options",
      token,
      {}
    );
    expect(r.status).toBe(200);
  });
});

describe("privileged tenant actions", () => {
  // USER_1 is owner of ORGANISATION_1; USER_3 a plain member there.
  const owner = TEST_ORG1_USER_1;
  const ownerKey = new SoftAuthenticator();
  const tenant = `/api/tenant/${TEST_ORGANISATION_1.id}`;
  const roleOf = async (userId: string) =>
    (
      await getDb()
        .select({ role: tenantMembers.role })
        .from(tenantMembers)
        .where(
          and(
            eq(tenantMembers.tenantId, TEST_ORGANISATION_1.id),
            eq(tenantMembers.userId, userId)
          )
        )
    )[0]?.role;

  beforeAll(async () => {
    await getDb()
      .delete(webauthnCredentials)
      .where(eq(webauthnCredentials.userId, owner.id));
    await ownerKey.register(owner.id);
  });

  afterEach(async () => {
    _GLOBAL_SERVER_CONFIG.privilegedTenantActionsRequireStepUp = false;
    await getDb()
      .update(tenantMembers)
      .set({ role: "member" })
      .where(
        and(
          eq(tenantMembers.tenantId, TEST_ORGANISATION_1.id),
          eq(tenantMembers.userId, withoutPasskey.id)
        )
      );
  });

  afterAll(async () => {
    await getDb()
      .delete(webauthnCredentials)
      .where(eq(webauthnCredentials.userId, owner.id));
    await getDb()
      .delete(tenantInvitations)
      .where(
        inArray(tenantInvitations.email, [
          "step-up-invite@example.com",
          "step-up-member-invite@example.com",
        ])
      );
  });

  test("off by default: a role change needs no step-up", async () => {
    const token = await passwordLogin(owner);
    const r = await call(
      "PUT",
      `${tenant}/members/${withoutPasskey.id}`,
      token,
      { role: "admin" }
    );
    expect(r.status).toBe(200);
    expect(await roleOf(withoutPasskey.id)).toBe("admin");
  });

  test("when on, a role change needs a fresh step-up", async () => {
    _GLOBAL_SERVER_CONFIG.privilegedTenantActionsRequireStepUp = true;
    const token = await passwordLogin(owner);
    const path = `${tenant}/members/${withoutPasskey.id}`;

    const blocked = await call("PUT", path, token, { role: "admin" });
    expect(blocked.status).toBe(403);
    expect(blocked.json.error).toBe("step_up_required");
    expect(await roleOf(withoutPasskey.id)).toBe("member");

    // An old proof is not enough.
    expect((await stepUp(token, ownerKey)).status).toBe(200);
    await setPasskeyVerifiedAt(token, new Date(Date.now() - 6 * 60_000));
    expect((await call("PUT", path, token, { role: "admin" })).status).toBe(
      403
    );

    expect((await stepUp(token, ownerKey)).status).toBe(200);
    expect((await call("PUT", path, token, { role: "admin" })).status).toBe(
      200
    );
    expect(await roleOf(withoutPasskey.id)).toBe("admin");
  });

  test("when on, granting admin/owner by invite or add needs a step-up", async () => {
    _GLOBAL_SERVER_CONFIG.privilegedTenantActionsRequireStepUp = true;
    const token = await passwordLogin(owner);
    const invite = await call("POST", `${tenant}/invite`, token, {
      email: "step-up-invite@example.com",
      role: "admin",
      sendMail: false,
    });
    expect(invite.status).toBe(403);
    expect(invite.json.error).toBe("step_up_required");

    const add = await call("POST", `${tenant}/members`, token, {
      userId: withoutPasskey.id,
      role: "owner",
    });
    expect(add.status).toBe(403);
  });

  test("when on, deleting the tenant needs a step-up", async () => {
    _GLOBAL_SERVER_CONFIG.privilegedTenantActionsRequireStepUp = true;
    const token = await passwordLogin(owner);
    const r = await call("DELETE", tenant, token);
    expect(r.status).toBe(403);
    expect(r.json.error).toBe("step_up_required");
  });

  test("when on, everyday tenant admin work stays free", async () => {
    _GLOBAL_SERVER_CONFIG.privilegedTenantActionsRequireStepUp = true;
    const token = await passwordLogin(owner);
    const invite = await call("POST", `${tenant}/invite`, token, {
      email: "step-up-member-invite@example.com",
      role: "member",
      sendMail: false,
    });
    expect(invite.status).toBe(200);
  });
});
