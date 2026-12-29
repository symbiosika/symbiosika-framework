/**
 * Unit tests for issuing and validating session JWTs.
 *
 * Runs the real code paths: `generateJwt` (auth/index.ts) signs, `checkToken`
 * (utils/hono-middlewares.ts) verifies. Only the server-side session lookup
 * (`isSessionValid`, a DB query) is replaced by a spy, so no database is needed.
 *
 * Background: session tokens are HS256. `jsonwebtoken` signs with
 * `JWT_PRIVATE_KEY` and verifies with `JWT_PUBLIC_KEY`, so both must hold the
 * same secret. The former RSA generator produced bare base64 keys (no PEM);
 * `jsonwebtoken` treats such strings as HMAC secrets, so two different values
 * could never verify each other. The regression tests below pin that down.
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
import { Hono } from "hono";
import jwtlib from "jsonwebtoken";
import { generateKeyPairSync } from "node:crypto";
import { generateJWTSecret } from "../utils/jwt-keys";

// The DB client is created at import (no connection is opened): it only
// needs parseable settings.
process.env.POSTGRES_HOST ??= "localhost";
process.env.POSTGRES_PORT ??= "5432";
process.env.POSTGRES_USER ??= "postgres";
process.env.POSTGRES_PASSWORD ??= "postgres";
process.env.POSTGRES_DB ??= "symbiosika";

// Env is read at module load: set it before importing the modules under test.
// Keep a value another test file may already have set (CI sets both equal).
const SECRET = (process.env.JWT_PRIVATE_KEY ||= generateJWTSecret());
process.env.JWT_PUBLIC_KEY ||= SECRET;

const { generateJwt } = await import("./index");
const { checkToken } = await import("../utils/hono-middlewares");
const sessionsModule = await import("./sessions");
const { _GLOBAL_SERVER_CONFIG } = await import("../../store");

const USER = {
  id: "00000000-0000-0000-0000-00000000a001",
  email: "jwt-test@example.com",
  firstname: "Jwt",
  surname: "Test",
};

const app = new Hono();
app.get("/check", async (c) => {
  try {
    return c.json(await checkToken(c));
  } catch (e) {
    return c.json({ error: (e as Error).message }, 401);
  }
});

const call = (headers: Record<string, string>) =>
  app.request("/check", { headers });
const bearer = (token: string) => call({ Authorization: `Bearer ${token}` });

type CheckBody = {
  usersId?: string;
  usersEmail?: string;
  sessionId?: string;
  scopes?: string[];
  error?: string;
};
const json = async (res: Response): Promise<CheckBody> =>
  (await res.json()) as CheckBody;

let sessionValid = true;
let sessionSpy: ReturnType<typeof spyOn>;
let previousAuthType: typeof _GLOBAL_SERVER_CONFIG.authType;

beforeAll(() => {
  previousAuthType = _GLOBAL_SERVER_CONFIG.authType;
  _GLOBAL_SERVER_CONFIG.authType = "local";
  sessionSpy = spyOn(sessionsModule, "isSessionValid").mockImplementation(
    async () => sessionValid
  );
});

afterEach(() => {
  sessionValid = true;
});

afterAll(() => {
  sessionSpy.mockRestore();
  _GLOBAL_SERVER_CONFIG.authType = previousAuthType;
});

describe("JWT issuance (generateJwt)", () => {
  test("issues an HS256 token with the user claims", async () => {
    const before = Math.floor(Date.now() / 1000);
    const { token, expiresAt } = await generateJwt(USER, 3600, {
      sid: "sid-1",
    });

    const decoded = jwtlib.decode(token, { complete: true })!;
    expect(decoded.header.alg).toBe("HS256");
    const payload = decoded.payload as jwtlib.JwtPayload;
    expect(payload.sub).toBe(USER.id);
    expect(payload.email).toBe(USER.email);
    expect(payload.sid).toBe("sid-1");
    expect(payload.exp! - payload.iat!).toBe(3600);
    expect(payload.iat!).toBeGreaterThanOrEqual(before);
    expect(Math.abs(expiresAt.getTime() - payload.exp! * 1000)).toBeLessThan(
      2000
    );
  });

  test("token is signed with JWT_PRIVATE_KEY", async () => {
    const { token } = await generateJwt(USER, 60, { sid: "sid-1" });
    expect(() =>
      jwtlib.verify(token, SECRET, { algorithms: ["HS256"] })
    ).not.toThrow();
    expect(() =>
      jwtlib.verify(token, generateJWTSecret(), { algorithms: ["HS256"] })
    ).toThrow("invalid signature");
  });
});

describe("JWT validation (checkToken)", () => {
  test("accepts a freshly issued token with a valid session (Bearer)", async () => {
    const { token } = await generateJwt(USER, 60, { sid: "sid-ok" });
    const res = await bearer(token);
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.usersId).toBe(USER.id);
    expect(body.usersEmail).toBe(USER.email);
    expect(body.sessionId).toBe("sid-ok");
    expect(body.scopes).toEqual(["all"]);
  });

  test("accepts the token from the jwt cookie", async () => {
    const { token } = await generateJwt(USER, 60, { sid: "sid-cookie" });
    const res = await call({ Cookie: `jwt=${token}` });
    expect(res.status).toBe(200);
    expect((await json(res)).usersId).toBe(USER.id);
  });

  test("rejects a token whose session was revoked", async () => {
    const { token } = await generateJwt(USER, 60, { sid: "sid-revoked" });
    expect((await bearer(token)).status).toBe(200);

    // Logout / password reset: same token, session gone → rejected even
    // though the signature is still cached as valid.
    sessionValid = false;
    const res = await bearer(token);
    expect(res.status).toBe(401);
    expect((await json(res)).error).toBe("Session is no longer valid");
  });

  test("rejects a session token without sid", async () => {
    const { token } = await generateJwt(USER, 60);
    const res = await bearer(token);
    expect(res.status).toBe(401);
    expect((await json(res)).error).toBe("Session is no longer valid");
  });

  test("accepts a service token without session check", async () => {
    const { token } = await generateJwt(USER, 60, {
      apiToken: true,
      scopes: ["read"],
    });
    sessionValid = false;
    const res = await bearer(token);
    expect(res.status).toBe(200);
    expect((await json(res)).scopes).toEqual(["read"]);
  });

  test("rejects an expired token", async () => {
    const token = jwtlib.sign(
      {
        sub: USER.id,
        email: USER.email,
        sid: "sid-exp",
        exp: Math.floor(Date.now() / 1000) - 10,
      },
      SECRET
    );
    const res = await bearer(token);
    expect(res.status).toBe(401);
    expect((await json(res)).error).toBe("jwt expired");
  });

  test("rejects a token signed with another secret", async () => {
    const token = jwtlib.sign(
      { sub: USER.id, email: USER.email, sid: "sid-x" },
      generateJWTSecret()
    );
    const res = await bearer(token);
    expect(res.status).toBe(401);
    expect((await json(res)).error).toBe("invalid signature");
  });

  test("rejects a token with a tampered payload", async () => {
    const { token } = await generateJwt(USER, 60, { sid: "sid-t" });
    const [h, , s] = token.split(".");
    const forged = Buffer.from(
      JSON.stringify({ sub: "attacker", email: "a@evil.test", sid: "sid-t" })
    ).toString("base64url");
    const res = await bearer(`${h}.${forged}.${s}`);
    expect(res.status).toBe(401);
  });

  test('rejects an unsigned token (alg "none")', async () => {
    const token = jwtlib.sign(
      { sub: USER.id, email: USER.email, sid: "sid-n" },
      null as unknown as string,
      { algorithm: "none" }
    );
    const res = await bearer(token);
    expect(res.status).toBe(401);
  });

  test("rejects an RS256 token (no algorithm confusion)", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const token = jwtlib.sign(
      { sub: USER.id, email: USER.email, sid: "sid-rs" },
      privateKey,
      { algorithm: "RS256" }
    );
    const res = await bearer(token);
    expect(res.status).toBe(401);
  });

  test("rejects a token without email or sub", async () => {
    const token = jwtlib.sign({ sub: USER.id, sid: "sid-m" }, SECRET);
    const res = await bearer(token);
    expect(res.status).toBe(401);
    expect((await json(res)).error).toBe("Invalid token");
  });

  test("rejects a request without any token", async () => {
    const res = await call({});
    expect(res.status).toBe(401);
    expect((await json(res)).error).toBe("Invalid token");
  });
});

describe("regression: why both JWT env vars must hold the same secret", () => {
  // What the former generator produced: bare base64 PKCS#8 / SPKI, no PEM.
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "der" },
    publicKeyEncoding: { type: "spki", format: "der" },
  });
  const privB64 = privateKey.toString("base64");
  const pubB64 = publicKey.toString("base64");

  test("bare base64 keys are used as HMAC secrets (HS256), not as RSA", () => {
    const token = jwtlib.sign({ sub: "u" }, privB64);
    expect(jwtlib.decode(token, { complete: true })!.header.alg).toBe("HS256");
  });

  test("two different values can never verify each other", () => {
    const token = jwtlib.sign({ sub: "u" }, privB64);
    expect(() => jwtlib.verify(token, pubB64)).toThrow("invalid signature");
  });

  test("RS256 is refused for bare base64 keys", () => {
    expect(() =>
      jwtlib.sign({ sub: "u" }, privB64, { algorithm: "RS256" })
    ).toThrow("asymmetric key");
  });
});
