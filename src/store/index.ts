import type {
  EmailTemplateFunction,
  PasskeyManagementStepUpPredicate,
  ServerSpecificConfig,
  WhatsAppIncomingWebhookHandler,
} from "../types";
import {
  stdTemplateInviteToOrganization,
  stdTemplateInviteToOrganizationWhenUserExists,
  stdTemplateMagicLink,
  stdTemplatePasswordReset,
  stdTemplatePasswordResetWelcome,
  stdTemplateVerifyEmail,
  stdTemplateEmailLoginCode,
  stdTemplateVerifyEmailChange,
  stdTemplateEmailChangeNotice,
} from "./email-templates";
import { defaultOAuthViews } from "../lib/oauth2/views";

/**
 * The global server config object
 * REMINDER: Never store user data inside a global variable
 */
export const _GLOBAL_SERVER_CONFIG = {
  appName: "App",
  port: 3000,
  basePath: "/api/v1/",
  baseUrl: "http://localhost:3000",
  logoUrl: undefined as string | undefined,
  allowedOrigins: <string[]>[],
  authType: <"local" | "auth0" | "hanko">"local",
  disablePasswordLogin: false,
  restrictRegistrationToDomains: <boolean | string[]>false,
  passkeyManagementRequiresStepUp: <boolean | PasskeyManagementStepUpPredicate>(
    false
  ),
  privilegedTenantActionsRequireStepUp: false,
  loginUrl: "/login.html",
  magicLoginVerifyUrl: "/magic-login-verify.html",
  verifyEmailUrl: "/verify-email.html",
  verifyEmailChangeUrl: "/change-email.html",
  resetPasswordUrl: "/reset-password.html",
  oauthCallbackUrl: "/oauth-callback.html",
  // Page that asks a brand-new social-login user for an invitation code when
  // the instance requires one. The social login redirects here instead of
  // creating an account. Override per app.
  oauthInvitationCodeUrl: "/oauth-invitation-code.html",
  // Landing page (relative to baseUrl) an existing user is redirected to after
  // accepting a tenant invitation via the emailed link. Override per app.
  invitationAcceptRedirectUrl: "/",
  jwtExpiresAfter: 60 * 60 * 24 * 30, // 30 days
  magicLinkTtl: 60 * 15, // 15 minutes
  // Confirmation links for an e-mail change land in a mailbox the user may
  // first have to open elsewhere, so they live longer than a magic link.
  emailChangeTtl: 60 * 60, // 1 hour
  useConsoleLogger: true,
  useLicenseSystem: false,
  allowOpenTenantCreation: false,
  publicKey: "",
  emailTemplates: {
    verifyEmail: stdTemplateVerifyEmail,
    magicLink: stdTemplateMagicLink,
    resetPassword: stdTemplatePasswordReset,
    resetPasswordWelcome: stdTemplatePasswordResetWelcome,
    inviteToOrganization: stdTemplateInviteToOrganization,
    inviteToOrganizationWhenUserExists:
      stdTemplateInviteToOrganizationWhenUserExists,
    emailLoginCode: stdTemplateEmailLoginCode,
    verifyEmailChange: stdTemplateVerifyEmailChange,
    emailChangeNotice: stdTemplateEmailChangeNotice,
    custom: {} as Record<string, EmailTemplateFunction>,
  },
  useWhatsApp: false,
  whatsAppIncomingWebhookHandler: undefined as
    | WhatsAppIncomingWebhookHandler
    | undefined,
  // Chunking strategy for splitting parsed documents into knowledge chunks.
  // "simple" (default) = word/character splitter; "smart" = markdown/table-aware.
  chunkingStrategy: <"simple" | "smart">"simple",
  // Opt-in source hashing for the knowledge sync. When true, the sync stores a
  // sha256 of the source and skips re-embedding an unchanged source on the next
  // run. Default false because computing the hash costs a little performance.
  enableSourceHashing: false,
  // Opt-in: pass the tenant's configured catalog attributes to the document
  // parsing service as structured extraction targets and write found values
  // back onto the page's `attributes`. Default false (adds a tenant-config
  // read per parse and only helps with a parser that supports extraction).
  enablePdfParserExtraction: false,
  // OAuth2 / OIDC Authorization Server (opt-in, default off)
  oauth2: {
    enabled: false,
    issuer: "" as string, // resolved to baseUrl when empty
    accessTokenTtl: 60 * 15, // 15 minutes
    refreshTokenTtl: 60 * 60 * 24 * 30, // 30 days
    authCodeTtl: 60, // 60 seconds
    requireConsentScreen: true,
    emailLoginCodeTtl: 60 * 10, // 10 minutes
    emailLoginCodeMaxAttempts: 5,
    introspectionSecret: "",
    dcrDefaultScopes: [] as string[], // empty = all supported scopes
    views: defaultOAuthViews,
  },
};

/**
 * Helper function to set the global server config
 * and replace the default values with the ones from the config
 */
export const setGlobalServerConfig = (config: ServerSpecificConfig) => {
  _GLOBAL_SERVER_CONFIG.port = config.port ?? 3000;
  _GLOBAL_SERVER_CONFIG.appName = config.appName ?? "App";
  _GLOBAL_SERVER_CONFIG.basePath = config.basePath ?? "/api/v1";
  _GLOBAL_SERVER_CONFIG.baseUrl =
    config.baseUrl ?? process.env.BASE_URL ?? "http://localhost:3000";
  _GLOBAL_SERVER_CONFIG.logoUrl = config.logoUrl ?? undefined;

  if (_GLOBAL_SERVER_CONFIG.basePath.endsWith("/")) {
    _GLOBAL_SERVER_CONFIG.basePath = _GLOBAL_SERVER_CONFIG.basePath.slice(
      0,
      -1
    );
  }

  const _ORIGINS_FROM_ENV = process.env.ALLOWED_ORIGINS;
  _GLOBAL_SERVER_CONFIG.allowedOrigins = _ORIGINS_FROM_ENV
    ? _ORIGINS_FROM_ENV.split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  _GLOBAL_SERVER_CONFIG.authType = config.authType ?? "local";
  _GLOBAL_SERVER_CONFIG.disablePasswordLogin =
    config.disablePasswordLogin === true;
  _GLOBAL_SERVER_CONFIG.restrictRegistrationToDomains =
    Array.isArray(config.restrictRegistrationToDomains)
      ? config.restrictRegistrationToDomains.map((domain) =>
          domain.trim().toLowerCase().replace(/^@/, "")
        )
      : config.restrictRegistrationToDomains === true;
  _GLOBAL_SERVER_CONFIG.passkeyManagementRequiresStepUp =
    typeof config.passkeyManagementRequiresStepUp === "function"
      ? config.passkeyManagementRequiresStepUp
      : config.passkeyManagementRequiresStepUp === true;
  _GLOBAL_SERVER_CONFIG.privilegedTenantActionsRequireStepUp =
    config.privilegedTenantActionsRequireStepUp === true;

  if (config.jwtExpiresAfter) {
    _GLOBAL_SERVER_CONFIG.jwtExpiresAfter = config.jwtExpiresAfter;
  }
  if (config.magicLinkTtl) {
    _GLOBAL_SERVER_CONFIG.magicLinkTtl = config.magicLinkTtl;
  }
  if (config.emailChangeTtl) {
    _GLOBAL_SERVER_CONFIG.emailChangeTtl = config.emailChangeTtl;
  }

  _GLOBAL_SERVER_CONFIG.useLicenseSystem = config.useLicenseSystem ?? false;
  _GLOBAL_SERVER_CONFIG.allowOpenTenantCreation =
    config.allowOpenTenantCreation ?? false;
  _GLOBAL_SERVER_CONFIG.publicKey = config.publicKey ?? "";

  _GLOBAL_SERVER_CONFIG.chunkingStrategy = config.chunkingStrategy ?? "simple";
  _GLOBAL_SERVER_CONFIG.enableSourceHashing =
    config.enableSourceHashing ?? false;
  _GLOBAL_SERVER_CONFIG.enablePdfParserExtraction =
    config.enablePdfParserExtraction ?? false;

  // Email Templates
  if (config.emailTemplates?.verifyEmail) {
    _GLOBAL_SERVER_CONFIG.emailTemplates.verifyEmail =
      config.emailTemplates.verifyEmail;
  }
  if (config.emailTemplates?.magicLink) {
    _GLOBAL_SERVER_CONFIG.emailTemplates.magicLink =
      config.emailTemplates.magicLink;
  }
  if (config.emailTemplates?.resetPassword) {
    _GLOBAL_SERVER_CONFIG.emailTemplates.resetPassword =
      config.emailTemplates.resetPassword;
  }
  if (config.emailTemplates?.inviteToOrganization) {
    _GLOBAL_SERVER_CONFIG.emailTemplates.inviteToOrganization =
      config.emailTemplates.inviteToOrganization;
  }
  if (config.emailTemplates?.inviteToOrganizationWhenUserExists) {
    _GLOBAL_SERVER_CONFIG.emailTemplates.inviteToOrganizationWhenUserExists =
      config.emailTemplates.inviteToOrganizationWhenUserExists;
  }
  if (config.emailTemplates?.resetPasswordWelcome) {
    _GLOBAL_SERVER_CONFIG.emailTemplates.resetPasswordWelcome =
      config.emailTemplates.resetPasswordWelcome;
  }
  if (config.emailTemplates?.emailLoginCode) {
    _GLOBAL_SERVER_CONFIG.emailTemplates.emailLoginCode =
      config.emailTemplates.emailLoginCode;
  }
  if (config.emailTemplates?.verifyEmailChange) {
    _GLOBAL_SERVER_CONFIG.emailTemplates.verifyEmailChange =
      config.emailTemplates.verifyEmailChange;
  }
  if (config.emailTemplates?.emailChangeNotice) {
    _GLOBAL_SERVER_CONFIG.emailTemplates.emailChangeNotice =
      config.emailTemplates.emailChangeNotice;
  }
  if (config.emailTemplates?.custom) {
    _GLOBAL_SERVER_CONFIG.emailTemplates.custom = {
      ..._GLOBAL_SERVER_CONFIG.emailTemplates.custom,
      ...config.emailTemplates.custom,
    };
  }

  // URLS
  if (config.loginUrl) {
    _GLOBAL_SERVER_CONFIG.loginUrl = config.loginUrl;
  }
  if (config.magicLoginVerifyUrl) {
    _GLOBAL_SERVER_CONFIG.magicLoginVerifyUrl = config.magicLoginVerifyUrl;
  }
  if (config.verifyEmailUrl) {
    _GLOBAL_SERVER_CONFIG.verifyEmailUrl = config.verifyEmailUrl;
  }
  if (config.verifyEmailChangeUrl) {
    _GLOBAL_SERVER_CONFIG.verifyEmailChangeUrl = config.verifyEmailChangeUrl;
  }
  if (config.resetPasswordUrl) {
    _GLOBAL_SERVER_CONFIG.resetPasswordUrl = config.resetPasswordUrl;
  }
  if (config.oauthInvitationCodeUrl) {
    _GLOBAL_SERVER_CONFIG.oauthInvitationCodeUrl =
      config.oauthInvitationCodeUrl;
  }
  if (config.oauthCallbackUrl) {
    _GLOBAL_SERVER_CONFIG.oauthCallbackUrl = config.oauthCallbackUrl;
  }
  if (config.invitationAcceptRedirectUrl) {
    _GLOBAL_SERVER_CONFIG.invitationAcceptRedirectUrl =
      config.invitationAcceptRedirectUrl;
  }

  // WhatsApp
  _GLOBAL_SERVER_CONFIG.useWhatsApp = config.useWhatsApp ?? false;
  if (config.whatsAppIncomingWebhookHandler) {
    _GLOBAL_SERVER_CONFIG.whatsAppIncomingWebhookHandler =
      config.whatsAppIncomingWebhookHandler;
  }

  // OAuth2 / OIDC
  const o = config.oauth2 ?? {};
  _GLOBAL_SERVER_CONFIG.oauth2 = {
    enabled: o.enabled ?? false,
    // issuer defaults to baseUrl (already resolved above)
    issuer: o.issuer?.trim() || _GLOBAL_SERVER_CONFIG.baseUrl,
    accessTokenTtl: o.accessTokenTtl ?? 60 * 15,
    refreshTokenTtl: o.refreshTokenTtl ?? 60 * 60 * 24 * 30,
    authCodeTtl: o.authCodeTtl ?? 60,
    requireConsentScreen: o.requireConsentScreen ?? true,
    emailLoginCodeTtl: o.emailLoginCodeTtl ?? 60 * 10,
    emailLoginCodeMaxAttempts: o.emailLoginCodeMaxAttempts ?? 5,
    introspectionSecret: o.introspectionSecret ?? "",
    dcrDefaultScopes: o.dcrDefaultScopes ?? [],
    views: { ...defaultOAuthViews, ...(o.views ?? {}) },
  };
};
