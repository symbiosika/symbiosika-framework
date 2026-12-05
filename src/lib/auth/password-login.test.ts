import { describe, test, expect, beforeAll, afterAll, afterEach } from "bun:test";
import { Hono } from "hono";
import type { SymbiosikaFrameworkHonoApp } from "../../types";
import { _GLOBAL_SERVER_CONFIG } from "../../store";
import {
  PasswordLoginDisabledError,
  assertPasswordLoginEnabled,
  isPasswordLoginEnabled,
} from "./password-login";
import { LocalAuth } from "./index";
import { definePublicUserRoutes } from "../../routes/user/public";
import { defineOAuth2Routes } from "../oauth2";
import { defaultLoginView } from "../oauth2/views";

/**
 * `disablePasswordLogin` must close every password flow. All checks run
 * before any database access, so these tests need no database.
 */
const originalOauth2 = _GLOBAL_SERVER_CONFIG.oauth2;

const setDisabled = (disabled: boolean) => {
  _GLOBAL_SERVER_CONFIG.disablePasswordLogin = disabled;
};

const app: SymbiosikaFrameworkHonoApp = new Hono();

const postJson = (path: string, body: unknown) =>
  app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

beforeAll(() => {
  _GLOBAL_SERVER_CONFIG.oauth2 = { ...originalOauth2, enabled: true };
  definePublicUserRoutes(app, "/api/v1");
  defineOAuth2Routes(app as any, "/api/v1");
});

afterEach(() => setDisabled(false));

afterAll(() => {
  setDisabled(false);
  _GLOBAL_SERVER_CONFIG.oauth2 = originalOauth2;
});

describe("password login switch", () => {
  test("is enabled by default", () => {
    expect(isPasswordLoginEnabled()).toBe(true);
    expect(() => assertPasswordLoginEnabled()).not.toThrow();
  });

  test("assert throws when disabled", () => {
    setDisabled(true);
    expect(isPasswordLoginEnabled()).toBe(false);
    expect(() => assertPasswordLoginEnabled()).toThrow(
      PasswordLoginDisabledError
    );
  });
});

describe("LocalAuth refuses password flows when disabled", () => {
  const cases: [string, () => Promise<unknown>][] = [
    ["login", () => LocalAuth.login("a@b.de", "pw", false)],
    ["authorize", () => LocalAuth.authorize("a@b.de", "pw")],
    ["register", () => LocalAuth.register("a@b.de", "pw", false, {})],
    ["setNewPassword", () => LocalAuth.setNewPassword("some-id", "pw")],
    ["changePassword", () => LocalAuth.changePassword("a@b.de", "old", "new")],
    ["forgotPasswort", () => LocalAuth.forgotPasswort("a@b.de")],
  ];
  for (const [name, fn] of cases) {
    test(name, async () => {
      setDisabled(true);
      await expect(fn()).rejects.toBeInstanceOf(PasswordLoginDisabledError);
    });
  }
});

describe("routes", () => {
  test("GET /user/login-methods reports password as enabled by default", async () => {
    const res = await app.request("/api/v1/user/login-methods");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ password: true });
  });

  test("GET /user/login-methods reports password as disabled", async () => {
    setDisabled(true);
    const res = await app.request("/api/v1/user/login-methods");
    expect(await res.json()).toEqual({ password: false });
  });

  test("POST /user/login with password answers 403", async () => {
    setDisabled(true);
    const res = await postJson("/api/v1/user/login", {
      email: "a@b.de",
      password: "pw",
    });
    expect(res.status).toBe(403);
  });

  test("POST /user/register answers 403", async () => {
    setDisabled(true);
    const res = await postJson("/api/v1/user/register", {
      email: "a@b.de",
      password: "pw",
    });
    expect(res.status).toBe(403);
  });

  test("POST /user/forgot-password answers 403", async () => {
    setDisabled(true);
    const res = await postJson("/api/v1/user/forgot-password", {
      email: "a@b.de",
    });
    expect(res.status).toBe(403);
  });

  test("POST /user/reset-password answers 403", async () => {
    setDisabled(true);
    const res = await postJson("/api/v1/user/reset-password", {
      token: "t",
      password: "pw",
    });
    expect(res.status).toBe(403);
  });

  test("POST /oauth/login/password answers 403", async () => {
    setDisabled(true);
    const res = await postJson("/oauth/login/password", {
      email: "a@b.de",
      password: "pw",
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      ok: false,
      error: "password_login_disabled",
    });
  });
});

describe("OAuth login view", () => {
  const base = { appName: "App", authorizeQuery: "client_id=x" };

  test("offers the password form by default", () => {
    const html = defaultLoginView(base);
    expect(html).toContain("Use password instead");
    expect(html).toContain('id="step-password"');
  });

  test("hides the password form when disabled", () => {
    const html = defaultLoginView({ ...base, passwordLoginEnabled: false });
    expect(html).not.toContain("Use password instead");
    expect(html).not.toContain('id="step-password"');
    expect(html).toContain("Send code");
  });
});
