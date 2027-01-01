import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { Hono } from "hono";
import { eq, inArray } from "drizzle-orm";
import type { SymbiosikaFrameworkHonoApp } from "../../types";
import { _GLOBAL_SERVER_CONFIG, setGlobalServerConfig } from "../../store";
import { getDb } from "../db/db-connection";
import {
  invitationCodes,
  registrationDomains,
  tenantInvitations,
  tenants,
  users,
} from "../db/db-schema";
import { initTests } from "../../test/init.test";
import { LocalAuth } from "../auth";
import {
  isEmailDomainAllowed,
  PreRegisterVerificationError,
} from "../auth/actions";
import { requestEmailChange } from "../auth/email-change";
import { createMagicLinkToken } from "../auth/magic-link";
import {
  completePendingOAuthRegistration,
  createPendingRegistrationToken,
} from "../auth/oauth2";
import { definePublicUserRoutes } from "../../routes/user/public";
import { createTenant } from "./tenants";

/** `restrictRegistrationToDomains`: only certain domains may register. */
const app: SymbiosikaFrameworkHonoApp = new Hono();

const DOMAIN = "restrict-test.example";
const INACTIVE = "restrict-inactive.example";
const ALLOWED = `user@${DOMAIN}`;
const ALLOWED_2 = `second@${DOMAIN}`;
const FOREIGN = "user@restrict-foreign.example";
const CODE = "restrict-registration-test-code";
const EMAILS = [ALLOWED, ALLOWED_2, FOREIGN, `user@${INACTIVE}`];

const exists = async (email: string) =>
  (await getDb().select().from(users).where(eq(users.email, email))).length > 0;

const magicLink = (email: string) =>
  app.request(
    `/api/v1/user/send-magic-link?email=${encodeURIComponent(email)}&createUserIfMissing=true`
  );

const socialSignUp = (email: string, invitationCode?: string) =>
  completePendingOAuthRegistration(
    createPendingRegistrationToken({
      profile: { email, id: `restrict-${email}`, provider: "github" },
      redirect: "/",
    }),
    invitationCode
  );

const removeUsers = () =>
  getDb().delete(users).where(inArray(users.email, EMAILS));

describe("restrictRegistrationToDomains", () => {
  const before = _GLOBAL_SERVER_CONFIG.restrictRegistrationToDomains;
  let tenantId = "";

  beforeAll(async () => {
    await initTests();
    definePublicUserRoutes(app, "/api/v1");
    tenantId = (await createTenant({ name: "Restrict Registration" })).id;
    await getDb()
      .insert(registrationDomains)
      .values([{ domain: DOMAIN }, { domain: INACTIVE, isActive: false }])
      .onConflictDoNothing();
  });

  beforeEach(async () => {
    _GLOBAL_SERVER_CONFIG.restrictRegistrationToDomains = true;
    await removeUsers();
  });

  afterEach(async () => {
    // Left active, a code would be demanded from every other test file.
    await getDb().delete(invitationCodes).where(eq(invitationCodes.code, CODE));
  });

  afterAll(async () => {
    _GLOBAL_SERVER_CONFIG.restrictRegistrationToDomains = before;
    try {
      await removeUsers();
      await getDb()
        .delete(registrationDomains)
        .where(inArray(registrationDomains.domain, [DOMAIN, INACTIVE]));
      await getDb().delete(tenants).where(eq(tenants.id, tenantId));
    } catch (err) {
      console.warn("[restrict-registration.test] cleanup failed:", err);
    }
  });

  test("is off by default: everybody can register", async () => {
    _GLOBAL_SERVER_CONFIG.restrictRegistrationToDomains = false;
    expect(await isEmailDomainAllowed(FOREIGN)).toBe(true);
    expect((await magicLink(FOREIGN)).status).toBe(200);
  });

  test("is read from defineServer's config", () => {
    const snapshot = { ..._GLOBAL_SERVER_CONFIG };
    try {
      for (const [given, expected] of [
        [true, true],
        [undefined, false],
        [[" @Example.COM", "b.example"], ["example.com", "b.example"]],
        [[], []],
      ]) {
        setGlobalServerConfig({
          appName: "test",
          restrictRegistrationToDomains: given,
        } as any);
        expect(_GLOBAL_SERVER_CONFIG.restrictRegistrationToDomains).toEqual(
          expected as any
        );
      }
    } finally {
      Object.assign(_GLOBAL_SERVER_CONFIG, snapshot);
    }
  });

  test("cleared domains register on every path", async () => {
    expect((await magicLink(ALLOWED.toUpperCase())).status).toBe(200);
    expect(await exists(ALLOWED)).toBe(true);
    await removeUsers();
    await LocalAuth.register(ALLOWED, "pw-123456", false, {});
    expect((await socialSignUp(ALLOWED_2)).user.email).toBe(ALLOWED_2);
  });

  test("other, inactive and sub domains are refused on every path", async () => {
    for (const email of [FOREIGN, `user@${INACTIVE}`, `user@sub.${DOMAIN}`]) {
      expect((await magicLink(email)).status).toBe(403);
      for (const signUp of [
        LocalAuth.register(email, "pw-123456", false, {}),
        socialSignUp(email),
      ]) {
        expect(signUp).rejects.toBeInstanceOf(PreRegisterVerificationError);
        await signUp.catch(() => {});
      }
      expect(await exists(email)).toBe(false);
    }
  });

  test("a list replaces the table", async () => {
    _GLOBAL_SERVER_CONFIG.restrictRegistrationToDomains = [
      "restrict-foreign.example",
    ];
    expect((await magicLink(FOREIGN.toUpperCase())).status).toBe(200);
    for (const email of [ALLOWED, "user@sub.restrict-foreign.example"]) {
      expect((await magicLink(email)).status).toBe(403);
      expect(await exists(email)).toBe(false);
    }
    _GLOBAL_SERVER_CONFIG.restrictRegistrationToDomains = [];
    expect((await magicLink(ALLOWED_2)).status).toBe(403);
  });

  test("neither a code nor an invitation makes an exception", async () => {
    await getDb()
      .insert(invitationCodes)
      .values({ code: CODE, isActive: true });
    await getDb()
      .insert(tenantInvitations)
      .values({ tenantId, email: FOREIGN, status: "pending", role: "member" });
    await expect(
      createMagicLinkToken(FOREIGN, "login", true, CODE)
    ).rejects.toBeInstanceOf(PreRegisterVerificationError);
    await expect(socialSignUp(FOREIGN, CODE)).rejects.toBeInstanceOf(
      PreRegisterVerificationError
    );
    expect(await exists(FOREIGN)).toBe(false);
  });

  test("existing accounts keep working but cannot move away", async () => {
    _GLOBAL_SERVER_CONFIG.restrictRegistrationToDomains = false;
    await createMagicLinkToken(FOREIGN, "login", true);
    _GLOBAL_SERVER_CONFIG.restrictRegistrationToDomains = true;
    expect((await magicLink(FOREIGN)).status).toBe(200);

    const [user] = await getDb()
      .select()
      .from(users)
      .where(eq(users.email, FOREIGN));
    await expect(
      requestEmailChange(user!.id, "other@restrict-foreign.example", false)
    ).rejects.toThrow("cannot be used");
    const request = await requestEmailChange(user!.id, ALLOWED, false);
    expect(request.newEmail).toBe(ALLOWED);
  });
});
