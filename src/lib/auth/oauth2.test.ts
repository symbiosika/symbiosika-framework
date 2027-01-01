import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import jwt from "jsonwebtoken";
import { _GLOBAL_SERVER_CONFIG } from "../../store";
import { getDb } from "../db/db-connection";
import { invitationCodes, tenantMembers, users } from "../db/db-schema";
import {
  initTests,
  TEST_ORG1_USER_1,
  TEST_ORGANISATION_1,
} from "../../test/init.test";
import { createTenantInvitation } from "../usermanagement/invitations";
import { createMagicLinkToken, verifyMagicLink } from "./magic-link";
import {
  OAuthAuth,
  completePendingOAuthRegistration,
  createOAuthCodeChallenge,
  createOAuthRandomToken,
  decodeOAuthTransaction,
  encodeOAuthTransaction,
  getOAuthRedirectUri,
  isOAuthProvider,
  isOAuthProviderActive,
  isSameOAuthState,
  sanitizeOAuthRedirect,
} from "./oauth2";

/**
 * Provider credentials are read lazily, so a suite can switch them on and off.
 */
const ENV_KEYS = [
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "MICROSOFT_CLIENT_ID",
  "MICROSOFT_CLIENT_SECRET",
  "MICROSOFT_TENANT_ID",
] as const;

const originalEnv = Object.fromEntries(
  ENV_KEYS.map((key) => [key, process.env[key]])
) as Record<(typeof ENV_KEYS)[number], string | undefined>;

const restoreEnv = () => {
  for (const key of ENV_KEYS) {
    const value = originalEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
};

const enableMicrosoft = () => {
  process.env.MICROSOFT_CLIENT_ID = "ms-client-id";
  process.env.MICROSOFT_CLIENT_SECRET = "ms-client-secret";
};

/**
 * `handleCallback` may also come back with "an invitation code is required"
 * instead of a session. Every test below that expects a plain sign-in goes
 * through this narrowing helper.
 */
const signInViaOAuth = async (
  ...args: Parameters<typeof OAuthAuth.handleCallback>
) => {
  const result = await OAuthAuth.handleCallback(...args);
  if (result.status !== "authenticated") {
    throw new Error(`expected an authenticated login, got ${result.status}`);
  }
  return result;
};

describe("OAuth provider configuration", () => {
  afterAll(restoreEnv);

  test("a provider needs client id AND secret to count as active", () => {
    delete process.env.MICROSOFT_CLIENT_ID;
    delete process.env.MICROSOFT_CLIENT_SECRET;
    expect(isOAuthProviderActive("microsoft")).toBe(false);

    // The confidential-client token exchange cannot work without the secret,
    // so a client id alone must not advertise the provider.
    process.env.MICROSOFT_CLIENT_ID = "ms-client-id";
    expect(isOAuthProviderActive("microsoft")).toBe(false);

    process.env.MICROSOFT_CLIENT_SECRET = "ms-client-secret";
    expect(isOAuthProviderActive("microsoft")).toBe(true);
    expect(OAuthAuth.getAvailableOAuthProviders().microsoft).toBe(true);
  });

  test("only known providers are accepted", () => {
    expect(isOAuthProvider("google")).toBe(true);
    expect(isOAuthProvider("microsoft")).toBe(true);
    expect(isOAuthProvider("facebook")).toBe(false);
    expect(isOAuthProvider("")).toBe(false);
  });

  test("the redirect URI is derived from baseUrl + basePath", () => {
    const originalBaseUrl = _GLOBAL_SERVER_CONFIG.baseUrl;
    const originalBasePath = _GLOBAL_SERVER_CONFIG.basePath;

    _GLOBAL_SERVER_CONFIG.baseUrl = "https://app.example.com";
    _GLOBAL_SERVER_CONFIG.basePath = "/api/v1";
    expect(getOAuthRedirectUri("microsoft")).toBe(
      "https://app.example.com/api/v1/user/auth/microsoft/callback"
    );

    // A trailing slash in the base path must not double up
    _GLOBAL_SERVER_CONFIG.basePath = "/api/v1/";
    expect(getOAuthRedirectUri("google")).toBe(
      "https://app.example.com/api/v1/user/auth/google/callback"
    );

    _GLOBAL_SERVER_CONFIG.baseUrl = originalBaseUrl;
    _GLOBAL_SERVER_CONFIG.basePath = originalBasePath;
  });

  test("the authorize URL carries client, state and PKCE", () => {
    enableMicrosoft();
    process.env.MICROSOFT_TENANT_ID = "contoso";

    const url = new URL(
      OAuthAuth.getAuthUrl("microsoft", {
        state: "st4te",
        codeChallenge: "ch4llenge",
      })
    );

    expect(url.origin).toBe("https://login.microsoftonline.com");
    expect(url.pathname).toBe("/contoso/oauth2/v2.0/authorize");
    expect(url.searchParams.get("client_id")).toBe("ms-client-id");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("state")).toBe("st4te");
    expect(url.searchParams.get("code_challenge")).toBe("ch4llenge");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("redirect_uri")).toBe(
      getOAuthRedirectUri("microsoft")
    );
    // The client secret must never reach a browser-visible URL
    expect(url.search).not.toContain("ms-client-secret");
  });

  test("Microsoft falls back to the common directory", () => {
    enableMicrosoft();
    delete process.env.MICROSOFT_TENANT_ID;

    const url = new URL(OAuthAuth.getMicrosoftAuthUrl({ state: "s" }));
    expect(url.pathname).toBe("/common/oauth2/v2.0/authorize");
  });

  test("Google gets its own authorize endpoint", () => {
    process.env.GOOGLE_CLIENT_ID = "g-client-id";
    process.env.GOOGLE_CLIENT_SECRET = "g-client-secret";

    const url = new URL(
      OAuthAuth.getGoogleAuthUrl({ state: "s", codeChallenge: "c" })
    );
    expect(url.origin).toBe("https://accounts.google.com");
    expect(url.searchParams.get("client_id")).toBe("g-client-id");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  });
});

describe("OAuth login transaction", () => {
  test("the PKCE challenge matches the RFC 7636 example", () => {
    // Test vector from RFC 7636 Appendix B
    expect(
      createOAuthCodeChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")
    ).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  test("random tokens are URL-safe and unique", () => {
    const a = createOAuthRandomToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(a).not.toBe(createOAuthRandomToken());
  });

  test("state comparison accepts only the exact value", () => {
    expect(isSameOAuthState("abc", "abc")).toBe(true);
    expect(isSameOAuthState("abc", "abd")).toBe(false);
    expect(isSameOAuthState("abc", "abcd")).toBe(false);
    expect(isSameOAuthState("abc", "")).toBe(false);
  });

  test("the transaction survives a cookie round-trip", () => {
    const tx = { state: "s1", verifier: "v1", redirect: "/app/" };
    expect(decodeOAuthTransaction(encodeOAuthTransaction(tx))).toEqual(tx);
  });

  test("unusable transaction cookies decode to null", () => {
    expect(decodeOAuthTransaction(undefined)).toBeNull();
    expect(decodeOAuthTransaction("")).toBeNull();
    expect(decodeOAuthTransaction("not-base64-json")).toBeNull();
    expect(
      decodeOAuthTransaction(
        Buffer.from(JSON.stringify({ state: "s" }), "utf8").toString("base64url")
      )
    ).toBeNull();
  });

  test("only server-relative redirect targets survive", () => {
    expect(sanitizeOAuthRedirect("/wiki/page-1", "/fallback")).toBe(
      "/wiki/page-1"
    );
    expect(sanitizeOAuthRedirect(undefined, "/fallback")).toBe("/fallback");
    expect(sanitizeOAuthRedirect("", "/fallback")).toBe("/fallback");
    // Open-redirect attempts
    expect(sanitizeOAuthRedirect("//evil.example.com", "/fallback")).toBe(
      "/fallback"
    );
    expect(sanitizeOAuthRedirect("/\\evil.example.com", "/fallback")).toBe(
      "/fallback"
    );
    expect(sanitizeOAuthRedirect("https://evil.example.com", "/fallback")).toBe(
      "/fallback"
    );
  });
});

/**
 * End-to-end callback handling with the provider stubbed out: `fetch` answers
 * the token and profile requests, everything else (user resolution, session
 * creation) runs for real against the test database.
 */
describe("OAuth callback handling", () => {
  const realFetch = globalThis.fetch;
  const NEW_USER_EMAIL = "oauth-new-user@symbiosika.de";
  const RENAME_BEFORE_EMAIL = "oauth-before-rename@symbiosika.de";
  const RENAMED_EMAIL = "oauth-renamed-user@symbiosika.de";
  const CONFLICT_OWNER_EMAIL = "oauth-conflict-owner@symbiosika.de";
  const CONFLICT_TAKEN_EMAIL = "oauth-conflict-taken@symbiosika.de";
  const COLLIDING_EMAIL = "oauth-colliding-id@symbiosika.de";
  const OTHER_PROVIDER_EMAIL = "oauth-google-user@symbiosika.de";
  const CREATED_EMAILS = [
    NEW_USER_EMAIL,
    RENAME_BEFORE_EMAIL,
    RENAMED_EMAIL,
    CONFLICT_OWNER_EMAIL,
    CONFLICT_TAKEN_EMAIL,
    COLLIDING_EMAIL,
    OTHER_PROVIDER_EMAIL,
  ];

  let profileResponse: Record<string, unknown> = {};
  let tokenResponse: Record<string, unknown> = { access_token: "ms-access" };
  const requests: { url: string; body?: string }[] = [];

  beforeAll(async () => {
    await initTests();
    enableMicrosoft();

    // Start from a never-linked account, whatever an earlier run left behind,
    // so the e-mail path and the id backfill below are actually exercised.
    await getDb()
      .update(users)
      .set({ extUserId: "" })
      .where(eq(users.id, TEST_ORG1_USER_1.id));

    globalThis.fetch = (async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input.url;
      requests.push({ url, body: init?.body?.toString() });

      if (url.includes("/oauth2/v2.0/token")) {
        return Response.json(tokenResponse, {
          status: tokenResponse.error ? 400 : 200,
        });
      }
      if (url.includes("graph.microsoft.com")) {
        return Response.json(profileResponse);
      }
      throw new Error(`unexpected fetch in test: ${url}`);
    }) as typeof fetch;
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    restoreEnv();
    try {
      await getDb().delete(users).where(inArray(users.email, CREATED_EMAILS));
    } catch (err) {
      console.warn("[oauth2.test] cleanup failed:", err);
    }
  });

  test("signs in an existing magic-link account instead of duplicating it", async () => {
    // Regression: resolving by `email + provider` tried to INSERT a second row
    // for an address that already existed, which the unique index on
    // users.email rejects — social login was impossible for every account that
    // had been created another way.
    profileResponse = {
      id: "ms-object-id-1",
      mail: TEST_ORG1_USER_1.email.toUpperCase(),
      givenName: "Ignored",
      surname: "Ignored",
    };

    const result = await signInViaOAuth(
      "microsoft",
      "auth-code",
      "pkce-verifier"
    );

    expect(result.user.id).toBe(TEST_ORG1_USER_1.id);
    expect(result.token.split(".").length).toBe(3);

    const rows = await getDb()
      .select({
        id: users.id,
        provider: users.provider,
        emailVerified: users.emailVerified,
        extUserId: users.extUserId,
      })
      .from(users)
      .where(eq(users.email, TEST_ORG1_USER_1.email));

    expect(rows.length).toBe(1);
    // The original provider is preserved; only the external id is linked
    expect(rows[0]?.provider).toBe("local");
    expect(rows[0]?.extUserId).toBe("ms-object-id-1");
    expect(rows[0]?.emailVerified).toBe(true);
  });

  test("sends the PKCE verifier and the secret to the token endpoint", async () => {
    const tokenRequest = requests.find((r) =>
      r.url.includes("/oauth2/v2.0/token")
    );
    const body = new URLSearchParams(tokenRequest?.body ?? "");

    expect(body.get("code")).toBe("auth-code");
    expect(body.get("code_verifier")).toBe("pkce-verifier");
    expect(body.get("client_secret")).toBe("ms-client-secret");
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("redirect_uri")).toBe(getOAuthRedirectUri("microsoft"));
  });

  test("registers an unknown address as a verified account", async () => {
    profileResponse = {
      id: "ms-object-id-2",
      userPrincipalName: NEW_USER_EMAIL,
      givenName: "Mia",
      surname: "Muster",
    };

    const result = await signInViaOAuth("microsoft", "code-2", "v-2");

    const rows = await getDb()
      .select({
        id: users.id,
        provider: users.provider,
        firstname: users.firstname,
        surname: users.surname,
        emailVerified: users.emailVerified,
      })
      .from(users)
      .where(eq(users.email, NEW_USER_EMAIL));

    expect(rows.length).toBe(1);
    expect(rows[0]?.id).toBe(result.user.id);
    expect(rows[0]?.provider).toBe("microsoft");
    expect(rows[0]?.firstname).toBe("Mia");
    expect(rows[0]?.surname).toBe("Muster");
    expect(rows[0]?.emailVerified).toBe(true);
  });

  test("an account created via OAuth can still use the magic link", async () => {
    // Both login methods must stay open on the same account: `users.provider`
    // only records how the account came to be, it never gates a login. The
    // magic-link flow resolves by e-mail and redeems by user id — no provider
    // check anywhere in between.
    const rows = await getDb()
      .select({ id: users.id, provider: users.provider })
      .from(users)
      .where(eq(users.email, NEW_USER_EMAIL));
    expect(rows[0]?.provider).toBe("microsoft");

    const magicToken = await createMagicLinkToken(NEW_USER_EMAIL, "login");
    const { user, token } = await verifyMagicLink(magicToken);

    expect(user.id).toBe(rows[0]!.id);
    expect(token.split(".").length).toBe(3);
  });

  test("prefers the subject id over the e-mail address and syncs the rename", async () => {
    // The `oid` is immutable, the address is not: after a rename in the
    // directory the profile arrives with a new e-mail, and only the subject id
    // still points at the right account. Matching on the address alone would
    // register a second account for the same person here.
    const [linked] = await getDb()
      .insert(users)
      .values({
        email: RENAME_BEFORE_EMAIL,
        firstname: "Before",
        surname: "Rename",
        provider: "local",
        extUserId: "ms-oid-rename",
        emailVerified: true,
        salt: "",
        password: "",
      })
      .returning({ id: users.id });

    profileResponse = {
      id: "ms-oid-rename",
      mail: RENAMED_EMAIL,
      givenName: "After",
      surname: "Rename",
    };

    const result = await signInViaOAuth("microsoft", "code-r", "v-r");

    expect(result.user.id).toBe(linked!.id);

    // No second account for the new address …
    const rows = await getDb()
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(inArray(users.email, [RENAME_BEFORE_EMAIL, RENAMED_EMAIL]));
    expect(rows.length).toBe(1);
    // … the rename is carried over to the account …
    expect(rows[0]?.id).toBe(linked!.id);
    expect(rows[0]?.email).toBe(RENAMED_EMAIL);
    // … and the session is issued for the new address
    expect(result.user.email).toBe(RENAMED_EMAIL);
  });

  test("keeps the login working when the new address is already taken", async () => {
    // users.email is unique. Failing the login here would lock a user out of an
    // account they demonstrably own, so the conflict is logged and the login
    // continues with the address on file.
    const [owner] = await getDb()
      .insert(users)
      .values({
        email: CONFLICT_OWNER_EMAIL,
        firstname: "Conflict",
        surname: "Owner",
        provider: "microsoft",
        extUserId: "ms-oid-conflict",
        emailVerified: true,
        salt: "",
        password: "",
      })
      .returning({ id: users.id });

    // Somebody else already holds the address the directory now reports
    await getDb()
      .insert(users)
      .values({
        email: CONFLICT_TAKEN_EMAIL,
        firstname: "Address",
        surname: "Squatter",
        provider: "local",
        extUserId: "",
        emailVerified: true,
        salt: "",
        password: "",
      });

    profileResponse = {
      id: "ms-oid-conflict",
      mail: CONFLICT_TAKEN_EMAIL,
    };

    const result = await signInViaOAuth("microsoft", "code-x", "v-x");

    // The login succeeds, on the right account, with the old address
    expect(result.user.id).toBe(owner!.id);
    expect(result.user.email).toBe(CONFLICT_OWNER_EMAIL);

    const rows = await getDb()
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(inArray(users.email, [CONFLICT_OWNER_EMAIL, CONFLICT_TAKEN_EMAIL]));
    expect(rows.length).toBe(2);
    // The other account keeps its address
    expect(
      rows.find((row) => row.email === CONFLICT_TAKEN_EMAIL)?.id
    ).not.toBe(owner!.id);
  });

  test("ignores a subject id that belongs to another provider", async () => {
    // Google `sub` and Microsoft `oid` live in unrelated id spaces, so an id
    // that matches across them is a coincidence — the login must fall back to
    // the e-mail address instead of taking over the other account.
    const [googleUser] = await getDb()
      .insert(users)
      .values({
        email: OTHER_PROVIDER_EMAIL,
        firstname: "Google",
        surname: "User",
        provider: "google",
        extUserId: "shared-subject-id",
        emailVerified: true,
        salt: "",
        password: "",
      })
      .returning({ id: users.id });

    profileResponse = {
      id: "shared-subject-id",
      userPrincipalName: COLLIDING_EMAIL,
    };

    const result = await signInViaOAuth("microsoft", "code-c", "v-c");

    expect(result.user.id).not.toBe(googleUser!.id);
    expect(result.user.email).toBe(COLLIDING_EMAIL);

    // The Google account keeps its identity
    const untouched = await getDb()
      .select({ provider: users.provider, extUserId: users.extUserId })
      .from(users)
      .where(eq(users.id, googleUser!.id));
    expect(untouched[0]?.provider).toBe("google");
    expect(untouched[0]?.extUserId).toBe("shared-subject-id");
  });

  test("a profile without a subject id is rejected", async () => {
    // Without an `oid` there is no stable identity to store — and an empty
    // extUserId would match the column default of every local account.
    profileResponse = { userPrincipalName: NEW_USER_EMAIL };

    await expect(
      signInViaOAuth("microsoft", "code-no-id", "v-no-id")
    ).rejects.toThrow(/subject id/i);
  });

  test("a second login with the same account does not create a duplicate", async () => {
    profileResponse = {
      id: "ms-object-id-2",
      userPrincipalName: NEW_USER_EMAIL,
    };

    await signInViaOAuth("microsoft", "code-3", "v-3");

    const rows = await getDb()
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, NEW_USER_EMAIL));

    expect(rows.length).toBe(1);
  });

  test("a failed token exchange surfaces as an error", async () => {
    tokenResponse = { error: "invalid_grant", error_description: "expired" };

    await expect(
      signInViaOAuth("microsoft", "stale-code", "v-4")
    ).rejects.toThrow(/invalid_grant/);

    tokenResponse = { access_token: "ms-access" };
  });

  test("a profile without an e-mail address is rejected", async () => {
    profileResponse = { id: "ms-object-id-3" };

    await expect(
      signInViaOAuth("microsoft", "code-5", "v-5")
    ).rejects.toThrow(/e-mail/i);
  });
});

/**
 * Social login on an instance that gates sign-ups behind general invitation
 * codes: a verified identity is not, on its own, permission to use the
 * instance.
 */
describe("OAuth sign-up with required invitation code", () => {
  const realFetch = globalThis.fetch;
  const CODE = "oauth-test-invitation-code";
  const GATED_EMAIL = "oauth-gated-user@symbiosika.de";
  const INVITED_EMAIL = "oauth-invited-user@symbiosika.de";
  const CREATED_EMAILS = [GATED_EMAIL, INVITED_EMAIL];

  let profileResponse: Record<string, unknown> = {};

  beforeAll(async () => {
    await initTests();
    enableMicrosoft();

    await getDb().delete(users).where(inArray(users.email, CREATED_EMAILS));
    await getDb()
      .insert(invitationCodes)
      .values({
        code: CODE,
        isActive: true,
        tenantId: TEST_ORGANISATION_1.id,
      })
      .onConflictDoUpdate({
        target: [invitationCodes.code],
        set: { isActive: true, tenantId: TEST_ORGANISATION_1.id },
      });

    globalThis.fetch = (async (input: any) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.includes("/oauth2/v2.0/token")) {
        return Response.json({ access_token: "ms-access" });
      }
      if (url.includes("graph.microsoft.com")) {
        return Response.json(profileResponse);
      }
      throw new Error(`unexpected fetch in test: ${url}`);
    }) as typeof fetch;
  });

  // An active invitation code left behind would make every other registration
  // in the dev database demand one, so the cleanup is not optional.
  afterAll(async () => {
    globalThis.fetch = realFetch;
    restoreEnv();
    try {
      await getDb().delete(invitationCodes).where(eq(invitationCodes.code, CODE));
      await getDb().delete(users).where(inArray(users.email, CREATED_EMAILS));
    } catch (err) {
      console.warn("[oauth2.test] cleanup failed:", err);
    }
  });

  test("an unknown address gets no account, only a pending registration", async () => {
    profileResponse = {
      id: "ms-oid-gated",
      userPrincipalName: GATED_EMAIL,
      givenName: "Gated",
      surname: "User",
    };

    const result = await OAuthAuth.handleCallback(
      "microsoft",
      "code-gated",
      "v-gated",
      "/static/app/"
    );

    expect(result.status).toBe("invitation_code_required");
    if (result.status !== "invitation_code_required") return;
    expect(result.email).toBe(GATED_EMAIL);
    expect(result.pendingRegistrationToken.split(".").length).toBe(3);

    // Nothing was written: the identity is verified, but unauthorised
    const rows = await getDb()
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, GATED_EMAIL));
    expect(rows.length).toBe(0);
  });

  test("the second attempt without a code is refused, with one it registers", async () => {
    profileResponse = {
      id: "ms-oid-gated",
      userPrincipalName: GATED_EMAIL,
      givenName: "Gated",
      surname: "User",
    };

    const pending = await OAuthAuth.handleCallback(
      "microsoft",
      "code-gated-2",
      "v-gated-2",
      "/static/app/"
    );
    if (pending.status !== "invitation_code_required") {
      throw new Error("expected a pending registration");
    }

    await expect(
      completePendingOAuthRegistration(pending.pendingRegistrationToken, "")
    ).rejects.toThrow(/invitation code/i);

    await expect(
      completePendingOAuthRegistration(
        pending.pendingRegistrationToken,
        "not-a-real-code"
      )
    ).rejects.toThrow(/not found/i);

    // Still nothing created by the failed attempts
    expect(
      (
        await getDb()
          .select({ id: users.id })
          .from(users)
          .where(eq(users.email, GATED_EMAIL))
      ).length
    ).toBe(0);

    const result = await completePendingOAuthRegistration(
      pending.pendingRegistrationToken,
      CODE
    );

    expect(result.user.email).toBe(GATED_EMAIL);
    expect(result.token.split(".").length).toBe(3);
    // The redirect target from the login start survives the detour
    expect(result.redirect).toBe("/static/app/");

    const rows = await getDb()
      .select({
        id: users.id,
        provider: users.provider,
        firstname: users.firstname,
        emailVerified: users.emailVerified,
      })
      .from(users)
      .where(eq(users.email, GATED_EMAIL));
    expect(rows.length).toBe(1);
    expect(rows[0]?.provider).toBe("microsoft");
    expect(rows[0]?.firstname).toBe("Gated");
    expect(rows[0]?.emailVerified).toBe(true);

    // The code pointed at a tenant, so the account is a member of it
    const memberships = await getDb()
      .select({ tenantId: tenantMembers.tenantId })
      .from(tenantMembers)
      .where(eq(tenantMembers.userId, rows[0]!.id));
    expect(memberships.map((m) => m.tenantId)).toContain(
      TEST_ORGANISATION_1.id
    );
  });

  test("a forged or foreign token is refused", async () => {
    await expect(
      completePendingOAuthRegistration("not.a.token", CODE)
    ).rejects.toThrow();

    // A valid signature with the wrong purpose must not pass either: session
    // JWTs are signed with the same key.
    const foreign = jwt.sign(
      { purpose: "tenant_invitation", profile: { email: GATED_EMAIL } },
      process.env.JWT_PRIVATE_KEY || "",
      { expiresIn: 60 }
    );
    await expect(
      completePendingOAuthRegistration(foreign, CODE)
    ).rejects.toThrow(/pending registration/i);
  });

  test("a pending tenant invitation replaces the invitation code", async () => {
    // Being invited into an organisation is authorisation enough — the same
    // rule the magic-link sign-up follows.
    await createTenantInvitation({
      tenantId: TEST_ORGANISATION_1.id,
      email: INVITED_EMAIL,
      role: "member",
      status: "pending",
    });

    profileResponse = {
      id: "ms-oid-invited",
      userPrincipalName: INVITED_EMAIL,
    };

    const result = await OAuthAuth.handleCallback(
      "microsoft",
      "code-invited",
      "v-invited"
    );

    expect(result.status).toBe("authenticated");
    if (result.status !== "authenticated") return;
    expect(result.user.email).toBe(INVITED_EMAIL);

    const memberships = await getDb()
      .select({ tenantId: tenantMembers.tenantId })
      .from(tenantMembers)
      .where(eq(tenantMembers.userId, result.user.id));
    expect(memberships.map((m) => m.tenantId)).toContain(
      TEST_ORGANISATION_1.id
    );
  });
});
