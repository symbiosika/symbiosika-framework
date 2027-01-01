import { describe, test, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { Hono } from "hono";
import { inArray } from "drizzle-orm";
import type { SymbiosikaFrameworkHonoApp } from "../../types";
import { getDb } from "../../lib/db/db-connection";
import { users } from "../../lib/db/db-schema";
import { initTests } from "../../test/init.test";
import {
  postOAuthLoginActions,
  preRegisterCustomVerifications,
  registerPostOAuthLoginAction,
  registerPreRegisterCustomVerification,
} from "../../lib/auth/actions";
import {
  OAUTH_LOGIN_TX_COOKIE,
  createOAuthCodeChallenge,
} from "../../lib/auth/oauth2";
import { definePublicUserRoutes } from "./public";

/**
 * "Sign in with GitHub" through the real routes; only GitHub itself is stubbed.
 */
const app: SymbiosikaFrameworkHonoApp = new Hono();

const EMAIL = "octocat@github-login.test";
const NEW_EMAIL = "octocat-new@github-login.test";
const ENV_KEYS = [
  "GITHUB_CLIENT_ID",
  "GITHUB_CLIENT_SECRET",
  "GITHUB_OAUTH_SCOPES",
  "GITHUB_URL",
  "GITHUB_API_URL",
] as const;
const originalEnv = ENV_KEYS.map((key) => [key, process.env[key]] as const);
const realFetch = globalThis.fetch;

const address = (email: string, primary = true, verified = true) => ({
  email,
  primary,
  verified,
});

let github: {
  user: Record<string, unknown>;
  emails: unknown;
  emailStatus: number;
  token: Record<string, unknown>;
};
let requests: { url: string; headers: Headers; body: string }[] = [];

const login = async () => {
  const start = await app.request(
    "/api/v1/user/auth/github?redirectUrl=%2Fstatic%2Fapp%2F"
  );
  const authorize = new URL(start.headers.get("location") ?? "");
  const cookie = (start.headers.get("set-cookie") ?? "").split(";")[0]!;
  const response = await app.request(
    `/api/v1/user/auth/github/callback?code=the-code&state=${authorize.searchParams.get("state")}`,
    { headers: { Cookie: cookie } }
  );
  return {
    authorize,
    transaction: JSON.parse(
      Buffer.from(
        decodeURIComponent(cookie.replace(`${OAUTH_LOGIN_TX_COOKIE}=`, "")),
        "base64url"
      ).toString()
    ),
    location: response.headers.get("location"),
    cookies: response.headers.getSetCookie().join("\n"),
  };
};

const accounts = () =>
  getDb()
    .select()
    .from(users)
    .where(inArray(users.email, [EMAIL, NEW_EMAIL]));

describe("Sign in with GitHub", () => {
  beforeAll(async () => {
    await initTests();
    definePublicUserRoutes(app, "/api/v1");
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(typeof input === "string" ? input : input.url);
      requests.push({
        url,
        headers: new Headers(init?.headers),
        body: String(init?.body ?? ""),
      });
      const { pathname } = new URL(url);
      if (pathname.endsWith("/login/oauth/access_token")) {
        return Response.json(github.token); // also errors come with 200
      }
      if (pathname.endsWith("/user")) return Response.json(github.user);
      if (pathname.endsWith("/user/emails")) {
        return Response.json(github.emails, { status: github.emailStatus });
      }
      throw new Error(`unexpected fetch in test: ${url}`);
    }) as typeof fetch;
  });

  beforeEach(async () => {
    for (const key of ENV_KEYS) delete process.env[key];
    process.env.GITHUB_CLIENT_ID = "gh-client-id";
    process.env.GITHUB_CLIENT_SECRET = "gh-client-secret";
    requests = [];
    github = {
      user: { id: 583231, login: "octocat", name: "Mona Lisa Octocat", email: null },
      emails: [address("other@github-login.test", false), address(EMAIL)],
      emailStatus: 200,
      token: { access_token: "gh-access" },
    };
    await getDb()
      .delete(users)
      .where(inArray(users.email, [EMAIL, NEW_EMAIL]));
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    for (const [key, value] of originalEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await getDb()
      .delete(users)
      .where(inArray(users.email, [EMAIL, NEW_EMAIL]))
      .catch((err) => console.warn("[oauth-github.test] cleanup failed:", err));
  });

  test("is offered only when fully configured", async () => {
    const providers = async () =>
      (await (await app.request("/api/v1/user/oauth-providers")).json()) as any;
    expect((await providers()).github).toBe(true);
    delete process.env.GITHUB_CLIENT_SECRET;
    expect((await providers()).github).toBe(false);
  });

  test("registers a new account with the verified primary address", async () => {
    const { authorize, transaction, location, cookies } = await login();

    expect(authorize.origin + authorize.pathname).toBe(
      "https://github.com/login/oauth/authorize"
    );
    expect(authorize.searchParams.get("scope")).toBe("read:user user:email");
    expect(authorize.searchParams.get("code_challenge")).toBe(
      createOAuthCodeChallenge(transaction.verifier)
    );
    expect(location).toBe("/static/app/");
    expect(cookies).toMatch(/(^|\n)jwt=[^;]+/);

    const [exchange, ...api] = requests;
    expect(exchange?.headers.get("accept")).toBe("application/json");
    expect(new URLSearchParams(exchange?.body).get("code_verifier")).toBe(
      transaction.verifier
    );
    for (const request of api) {
      expect(request.url).toStartWith("https://api.github.com/");
      expect(request.headers.get("user-agent")).toBeTruthy();
      expect(request.headers.get("authorization")).toBe("Bearer gh-access");
    }

    const rows = await accounts();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      email: EMAIL,
      provider: "github",
      extUserId: "583231",
      emailVerified: true,
      firstname: "Mona Lisa",
      surname: "Octocat",
    });
  });

  test("uses the login when the account has no name", async () => {
    github.user.name = null;
    await login();
    expect((await accounts())[0]).toMatchObject({
      firstname: "octocat",
      surname: "",
    });
  });

  test("links an existing account and finds it after an address change", async () => {
    const [existing] = await getDb()
      .insert(users)
      .values({ email: EMAIL, firstname: "Local", surname: "User" })
      .returning();
    await login();
    github.emails = [address(NEW_EMAIL)];
    await login();

    const rows = await accounts();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: existing!.id,
      provider: "local",
      email: NEW_EMAIL,
      extUserId: "583231",
    });
  });

  test("refuses accounts without a verified primary address", async () => {
    // A public address does not help: /user does not say if it is verified.
    github.user.email = EMAIL;
    for (const emails of [
      [],
      [address(EMAIL, true, false)],
      [address(EMAIL, false, true)],
    ]) {
      github.emails = emails;
      const { location, cookies } = await login();
      expect(location).toContain("error=oauth_no_email");
      expect(cookies).not.toMatch(/(^|\n)jwt=/);
    }
    expect(await accounts()).toHaveLength(0);
  });

  test("fails when GitHub refuses the code or the address request", async () => {
    github.emailStatus = 403;
    github.emails = { message: "Resource not accessible by integration" };
    expect((await login()).location).toContain("error=oauth_failed");

    github.token = { error: "bad_verification_code" };
    expect((await login()).location).toContain("error=oauth_failed");
    expect(await accounts()).toHaveLength(0);
  });

  test("supports GitHub Enterprise Server and custom scopes", async () => {
    process.env.GITHUB_URL = "https://ghe.test/";
    process.env.GITHUB_API_URL = "https://ghe.test/api/v3";
    process.env.GITHUB_OAUTH_SCOPES = "user:email repo";
    const { authorize } = await login();
    expect(authorize.origin).toBe("https://ghe.test");
    expect(authorize.searchParams.get("scope")).toBe("user:email repo");
    expect(requests.map((r) => r.url)).toContain("https://ghe.test/api/v3/user");
  });

  describe("hooks", () => {
    test("the post-login action receives the access token on every login", async () => {
      const calls: unknown[] = [];
      registerPostOAuthLoginAction(async (c, login) => {
        calls.push(login);
        c.header("Set-Cookie", "from-hook=1", { append: true });
      });
      try {
        await login();
        const { cookies } = await login();
        const [user] = await accounts();
        const expected = {
          provider: "github",
          userId: user!.id,
          accessToken: "gh-access",
        };
        expect(calls).toEqual([expected, expected]);
        expect(cookies).toContain("from-hook=1");
        expect(cookies).toMatch(/(^|\n)jwt=/);
      } finally {
        postOAuthLoginActions.pop();
      }
    });

    test("a throwing post-login action aborts the login", async () => {
      registerPostOAuthLoginAction(async () => {
        throw new Error("no");
      });
      try {
        const { location, cookies } = await login();
        expect(location).toContain("error=oauth_failed");
        expect(cookies).not.toMatch(/(^|\n)jwt=/);
      } finally {
        postOAuthLoginActions.pop();
      }
    });

    test("pre-register verifications know the provider", async () => {
      const seen: unknown[] = [];
      registerPreRegisterCustomVerification(async (_email, meta) => {
        seen.push(meta.oauthProvider);
        return { success: false };
      });
      try {
        expect((await login()).location).toContain(
          "error=registration_not_allowed"
        );
        expect(seen).toEqual(["github"]);
      } finally {
        preRegisterCustomVerifications.pop();
      }
    });
  });
});
