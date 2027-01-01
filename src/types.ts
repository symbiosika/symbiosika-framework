import type { Context, Hono } from "hono";
import type { BlankSchema } from "hono/types";
import type { PermissionDefinitionPerTable } from "./lib/types/permission-checker";
import type { JobHandlerRegister } from "./lib/jobs";
import type { Task } from "./lib/cron";
import type { SyncItem } from "./lib/types/sync";
import type { ProcessedWhatsAppMessage } from "./lib/communication/whatsapp";
import type {
  PostProcessor,
  PostProcessorResolver,
} from "./lib/knowledge/parsing/post-processors";
import type { McpServerDefinition } from "./lib/mcp/types";

export type { SyncItem };
export type { JobHandlerRegister };
export type {
  McpServerDefinition,
  McpToolDefinition,
  McpResourceDefinition,
  McpRequestContext,
  McpToolResult,
  McpContentBlock,
} from "./lib/mcp/types";
export { HTTPException } from "hono/http-exception";
export type { ProcessedWhatsAppMessage };

/**
 * The user who acts on behalf of the authenticated user (impersonation).
 * Taken from the RFC 8693 `act` claim of the token.
 */
export type TokenActor = {
  id: string;
  email: string;
};

/**
 * Decides per request whether passkey management (adding a further passkey,
 * deleting one) needs a step-up for this user. See
 * `passkeyManagementRequiresStepUp`.
 */
export type PasskeyManagementStepUpPredicate = (
  c: Context,
  userId: string
) => boolean | Promise<boolean>;

export type SFContextVariables = {
  usersId: string;
  usersEmail: string;
  usersRoles: string[];
  scopes: string[];
  /** Server-side session id (sid claim) for interactive logins; undefined for service/external tokens. */
  sessionId?: string;
  /** Token `type` claim (e.g. "connection" for server-to-server tokens). */
  tokenType?: string;
  /** Token `tenantId` claim — for connection tokens, the tenant they may act for. */
  tokenTenantId?: string;
  /** Set when the token is an impersonation token: who is acting as `usersId`. */
  actor?: TokenActor;
};

export interface SymbiosikaFrameworkHonoApp
  extends Hono<{ Variables: SFContextVariables }, BlankSchema, "/"> {}

type UserInfo = {
  firstname: string;
  surname: string;
  email: string;
};

export type EmailTemplateFunction = (data: {
  appName: string;
  baseUrl: string;
  logoUrl?: string;
  link?: string;
  /** One-time login code (OTP), e.g. for the OAuth email-login flow. */
  code?: string;
  /** Target address of a pending e-mail change (change flow only). */
  newEmail?: string;
  /** Current address of the account in a pending e-mail change. */
  oldEmail?: string;
  user?: UserInfo;
  tenant?: {
    id: string;
    name: string;
  };
}) => Promise<{ html: string; subject: string }>;

export type WhatsAppIncomingWebhookHandler = (
  messages: ProcessedWhatsAppMessage[]
) => Promise<void>;

export interface ServerSpecificConfig {
  port?: number;
  // Largest request body the server accepts, in bytes. Bun refuses anything
  // bigger with a 413 before any route runs, so apps that take large uploads
  // must raise this. Default: Bun's own limit (128 MB).
  maxRequestBodySize?: number;
  // Lets every user create further tenants via POST /tenant. Default: false,
  // i.e. a user can only create a tenant while not yet a member of one.
  allowOpenTenantCreation?: boolean;
  appName?: string;
  basePath?: string;
  baseUrl?: string;
  logoUrl?: string;

  loginUrl?: string;
  magicLoginVerifyUrl?: string;
  verifyEmailUrl?: string;
  // Page that confirms a pending e-mail *change* of an existing account.
  // Defaults to "/change-email.html".
  verifyEmailChangeUrl?: string;
  resetPasswordUrl?: string;
  oauthCallbackUrl?: string;
  // Page a brand-new social-login user is sent to when the instance requires an
  // invitation code. Defaults to "/oauth-invitation-code.html".
  oauthInvitationCodeUrl?: string;
  // Where an existing user is redirected after accepting a tenant invitation
  // via the emailed link (relative to baseUrl). Defaults to "/".
  invitationAcceptRedirectUrl?: string;

  authType?: "local" | "auth0" | "hanko";
  // Switch off the classic e-mail + password login completely. Login,
  // registration with a password, forgot/reset password and changing the own
  // password then answer 403, and the login pages hide the password option.
  // Magic link, e-mail code, passkeys and social logins keep working.
  // Default: false (password login enabled).
  disablePasswordLogin?: boolean;
  // Only addresses of these domains may register, on every sign-up path, and
  // accounts can only change to such an address. Either a list, e.g.
  // ["example.com"], or `true` for the active rows of `registration_domains`.
  // Exact match, subdomains need their own entry. Neither an invitation code nor
  // a tenant invitation makes an exception. Existing accounts keep working.
  // With an empty list or table nobody can register.
  // Default: false (everybody; the table only waives the invitation code).
  restrictRegistrationToDomains?: boolean | string[];
  // Adding a further passkey (when the user already has one) and deleting a
  // passkey require a fresh passkey step-up. Turn this on as soon as the app
  // uses `requirePasskeyStepUp`: without it, anyone holding a
  // password/magic-link session can enrol their own passkey and pass every
  // passkey gate. A function limits the rule to some users (e.g. only admins,
  // so regular users can always manage their passkeys freely).
  // Default: false (backwards compatible).
  passkeyManagementRequiresStepUp?: boolean | PasskeyManagementStepUpPredicate;
  // Privileged tenant actions need a fresh passkey step-up: granting the
  // admin/owner role (invite or add with that role), changing a member's role
  // and deleting the tenant. Default: false (backwards compatible).
  privilegedTenantActionsRequireStepUp?: boolean;
  jwtExpiresAfter?: number;
  // TTL for magic-link tokens (login, email verification, password reset),
  // in seconds. Default 900 (15m).
  magicLinkTtl?: number;
  // TTL for e-mail change confirmation tokens, in seconds. Longer than
  // `magicLinkTtl` by default (3600 = 1h) because the link is sent to a
  // mailbox the user may not have open in the current browser session.
  emailChangeTtl?: number;

  // OAuth2 / OIDC Authorization Server (opt-in).
  // When enabled, the app acts as an OAuth2/OIDC provider so third-party
  // clients can authenticate users and call the API on their behalf.
  // See docs/framework/16_OAuth2_OIDC_Provider.md
  oauth2?: {
    enabled?: boolean; // default false
    issuer?: string; // default = baseUrl (used for metadata + JWT `iss`)
    accessTokenTtl?: number; // seconds, default 900 (15m)
    refreshTokenTtl?: number; // seconds, default 2592000 (30d)
    authCodeTtl?: number; // seconds, default 60
    requireConsentScreen?: boolean; // default true
    emailLoginCodeTtl?: number; // seconds, default 600 (10m)
    emailLoginCodeMaxAttempts?: number; // default 5
    // Shared secret for RFC 7662 token introspection (resource servers send this as Bearer).
    introspectionSecret?: string;
    // Scopes assigned to dynamically registered clients (RFC 7591) that omit
    // `scope` in their registration request. Empty/unset = all supported
    // scopes. MCP clients like claude.ai register without `scope` and then
    // request the scopes advertised by the resource server, so an empty
    // client allow-list would fail every authorize request with invalid_scope.
    dcrDefaultScopes?: string[];
    // Override the default login/consent/tenant-select HTML (like emailTemplates).
    views?: Partial<import("./lib/oauth2/views").OAuthViews>;
  };

  jobHandlers?: JobHandlerRegister[];
  /**
   * Disable the background job queue on this instance. The framework normally
   * starts the queue unconditionally because built-in handlers (e.g. async
   * document ingestion for the knowledge routes) depend on it. Set this to
   * `true` only when a separate, dedicated worker process drains the queue —
   * otherwise ingestion jobs created via the knowledge routes stay `pending`.
   */
  disableJobQueue?: boolean;

  customEnvVariablesToCheckOnStartup?: string[];
  customHonoApps?: {
    baseRoute: string;
    app: (app: Hono<{ Variables: SFContextVariables }>) => void;
  }[];
  customHonoAppsWithAuth?: {
    baseRoute: string;
    app: (app: Hono<{ Variables: SFContextVariables }>) => void;
  }[];
  /**
   * MCP servers this app exposes (Model Context Protocol over Streamable
   * HTTP). Each entry is mounted at the DOMAIN ROOT (default `/mcp`), with
   * authentication (OAuth2 access tokens incl. audience check, API tokens),
   * RFC 9728 discovery and CORS handled by the framework. `instructions`,
   * `tools` and `resources` may be resolver functions and are re-resolved on
   * every request — so instructions can live in the database per tenant and
   * the tool list can depend on the calling user's permissions.
   * See ./lib/mcp/types.ts.
   */
  mcpServers?: McpServerDefinition[];
  customDbSchema?: any; // Drizzle Schema
  customCollectionPermissions?: PermissionDefinitionPerTable;
  staticPrivateDataPath?: string;
  staticPublicDataPath?: string;
  /**
   * Path prefixes inside the public static folder that must NOT be served.
   *
   * For bundles that ship in the image but are switched off on this instance
   * — the files stay on disk, the routes answer 404. The rest of the folder,
   * including the login pages, remains reachable, so this is not a way to turn
   * the public mount off as a whole.
   *
   * Matched on whole path segments: `["reports"]` hides `/reports` and
   * everything below it, but not `/reports-archive`. Entries that normalise to
   * nothing are ignored rather than matching everything.
   */
  staticPublicExclude?: string[];
  /**
   * Path prefixes inside the **private** static folder that are served without
   * the login redirect.
   *
   * For bundles that authenticate themselves rather than relying on the session
   * cookie — an SPA embedded in a host application (Microsoft Teams, an iframe
   * on another site) cannot receive a cross-site cookie on the document load,
   * so it would be redirected to the login page before its own code ever runs.
   * Listing its folder here hands out the bundle; every API route it calls stays
   * authenticated as before.
   *
   * Only for content that carries no secrets. Matched on whole path segments,
   * relative to the mount: `["app"]` opens `/static/app` and everything below
   * it, but not `/static/app-internal`. Entries that normalise to nothing are
   * ignored rather than matching everything.
   */
  staticPrivateExclude?: string[];

  // Registration Flow
  /**
   * Optional checks that run before a NEW account is created, on every sign-up
   * path: password registration, magic link (`createUserIfMissing`), social
   * login and hanko. An app can refuse an address its own rules forbid; the
   * returned `message` is shown to the user (HTTP 403 on the register and
   * magic-link endpoints, `?error=registration_not_allowed` on the social
   * login redirect). Logins of existing accounts are never affected.
   */
  customPreRegisterCustomVerifications?: CustomPreRegisterVerification[];
  customPostRegisterActions?: CustomPostRegisterAction[];
  /**
   * Run after a social login, before the auth cookies are set. This is the only
   * place an app gets the provider's access token; the framework discards it.
   */
  customPostOAuthLoginActions?: CustomPostOAuthLoginAction[];
  customPostConnectionActions?: CustomPostConnectionAction[];

  // Email change flow
  /**
   * Checks that run before an e-mail change request is created. An app can
   * refuse a change its own rules forbid (e.g. a staff address that must not
   * become a private one); the returned `message` is shown to the user.
   */
  customPreEmailChangeVerifications?: CustomPreEmailChangeVerification[];
  /**
   * Actions that run after a confirmed change has been written to the account.
   * The typical use is an app-level audit trail ("who changed what, when").
   */
  customPostEmailChangeActions?: CustomPostEmailChangeAction[];

  // Outgoing e-mails
  /**
   * Actions that run after every e-mail send attempt — the framework's own
   * login, verification and invitation mails included. The typical use is an
   * app-level record of what was sent to whom and when; the action sees
   * metadata (recipients, subject, outcome, timestamp), never the body.
   */
  customPostEmailSendActions?: CustomPostEmailSendAction[];

  // Knowledge post processors
  /**
   * Post processors registered at server start. They run after a document is
   * parsed to markdown (PDF/OCR, URL, uploaded file, plain text) and before it
   * is stored, and are selected per-import by `name` via `usePostProcessors`.
   */
  customPostProcessors?: PostProcessor[];

  /**
   * Dynamic resolvers for post-processor names missing from the static
   * registry (e.g. tenant-scoped `agent:<uuid>` processors resolved from the
   * DB at import time). Consulted in order; first non-undefined wins.
   */
  customPostProcessorResolvers?: PostProcessorResolver[];

  /**
   * Chunking strategy used when a parsed document is split into knowledge
   * chunks before embedding.
   *   - "simple": word/character splitter (default).
   *   - "smart":  markdown/table-aware splitter that keeps tables atomic,
   *               repeats the header on oversized tables and chunks free text
   *               at paragraph/heading boundaries.
   * Default: "simple".
   */
  chunkingStrategy?: "simple" | "smart";

  /**
   * Opt-in source hashing for the knowledge sync (`upsertKnowledgeFromText`).
   * When true, the sync stores a sha256 of the source in the indexed
   * `knowledge_entry.source_hash` column and, on the next run, skips
   * re-parsing/re-chunking/re-embedding a source whose hash is unchanged.
   * Can be overridden per call via `computeSourceHash`.
   * Default: false (computing the hash costs a little performance).
   */
  enableSourceHashing?: boolean;

  /**
   * Opt-in: pass the tenant's configured catalog attributes (see
   * knowledge-config `attributes`) to the PDF/document parsing service as
   * structured extraction targets. When true, `parseFile`/`parseDocument`
   * load the tenant attribute definitions and set `PdfParserOptions.extract`
   * so a capable parser tries to fill those fields from the document; the
   * extracted values are written back onto the resulting page's `attributes`
   * (only into keys that are still empty and pass facet validation).
   * Can be overridden per call via `extractAttributes`.
   * Default: false.
   */
  enablePdfParserExtraction?: boolean;

  // CRON
  customCronJobs?: Task[];
  /**
   * Schedule (standard Linux cron syntax) for the expired-files cleanup
   * job that removes orphaned wiki images and other expired files.
   * Default: "0 3 * * 0" (weekly, Sunday 03:00).
   */
  fileCleanupCron?: string;
  /**
   * Schedule (standard Linux cron syntax) for the debounced knowledge page-summary
   * sweeper. Only active when a global LLM is configured (AI_PROVIDER).
   * Default: "* * * * *" (every minute).
   */
  knowledgeSummarySweepCron?: string;

  // stripe
  useStripe?: boolean;

  // logging in console (hono logger)
  useConsoleLogger?: boolean;

  // Licencing
  useLicenseSystem?: boolean;
  publicKey?: string;

  // WhatsApp
  useWhatsApp?: boolean;
  whatsAppIncomingWebhookHandler?: WhatsAppIncomingWebhookHandler;

  // Email Templates
  emailTemplates?: {
    verifyEmail?: EmailTemplateFunction;
    magicLink?: EmailTemplateFunction;
    resetPassword?: EmailTemplateFunction;
    resetPasswordWelcome?: EmailTemplateFunction;
    inviteToOrganization?: EmailTemplateFunction;
    inviteToOrganizationWhenUserExists?: EmailTemplateFunction;
    emailLoginCode?: EmailTemplateFunction;
    /** Confirmation mail sent to the NEW address of a pending e-mail change. */
    verifyEmailChange?: EmailTemplateFunction;
    /** Heads-up mail sent to the OLD address when a change was requested. */
    emailChangeNotice?: EmailTemplateFunction;
    custom?: Record<string, EmailTemplateFunction>;
  };
}

export interface DBStandardData {
  name?: string;
  description?: string;
  schemaName: string;
  entries: any[];
}

/**
 * Custom pre-register verification.
 *
 * For a social sign-up `meta.oauthProvider` names the provider. The password
 * register endpoint passes the client's own `meta` through, so only rely on it
 * together with `disablePasswordLogin`.
 */
export type CustomPreRegisterVerification = (
  email: string,
  meta: any
) => Promise<{ success: boolean; message?: string }>;

/**
 * Custom post-OAuth-login action: every social login (not only the first one),
 * with the request context and the provider's access token, e.g. to call the
 * provider's API as this user later on. Throwing aborts the login.
 *
 * Not called when a sign-up is completed with an invitation code: the token is
 * not kept while the user looks for the code. The next login calls it again.
 */
export type CustomPostOAuthLoginAction = (
  c: Context,
  login: {
    provider: "google" | "microsoft" | "github";
    userId: string;
    accessToken: string;
  }
) => Promise<void>;

/**
 * Custom post-register action.
 *
 * The `meta` argument contains the same object passed to the register flow
 * (for the local register endpoint this is the `meta` field of the request
 * body, for the magic-link flow it is assembled from query parameters).
 * A register flow may carry custom per-user data in `meta.customRegisterData`
 * which will be persisted on the user row (`users.meta.customRegisterData`)
 * and is available to post-register actions.
 */
export type CustomPostRegisterAction = (
  userId: string,
  email: string,
  meta?: {
    invitationCode?: string;
    customRegisterData?: Record<string, any>;
    [key: string]: any;
  }
) => Promise<void>;

/** What an e-mail change hook is told about the change. */
export type EmailChangeContext = {
  userId: string;
  /** The address on the account right now. */
  oldEmail: string;
  /** The requested (pre-verification) resp. applied (post-action) address. */
  newEmail: string;
};

/**
 * Custom verification that runs BEFORE an e-mail change request is created.
 *
 * The framework only knows the technical rules (address well-formed, not the
 * current one, not taken). Everything else is app knowledge: which addresses a
 * particular account may move to at all. Returning `success: false` refuses
 * the request and `message` is passed to the user unchanged, so write it for
 * the person reading it.
 *
 * Runs on the request, not on the confirmation: refusing early means no
 * confirmation mail is ever sent to an address that could not be used anyway.
 */
export type CustomPreEmailChangeVerification = (
  context: EmailChangeContext
) => Promise<{ success: boolean; message?: string }>;

/**
 * Custom action that runs AFTER a confirmed change was written to the account.
 *
 * At this point the change is a fact — `users.email` already holds the new
 * address. An action that throws therefore cannot undo anything, so its error
 * is logged and swallowed instead of failing the request the user is waiting
 * on. Keep actions to bookkeeping (audit log, downstream sync, notification).
 */
export type CustomPostEmailChangeAction = (
  context: EmailChangeContext
) => Promise<void>;

/** What a post-send action is told about one outgoing e-mail. */
export type EmailSentContext = {
  /** Recipients the mail was addressed to, as handed to the mailer. */
  recipients: string[];
  subject: string;
  /** The effective sender (explicit one, else `SMTP_DEFAULT_SENDER`). */
  sender?: string;
  /**
   * Whether the mailer considers the mail sent. `false` means it gave up after
   * all retries, or the options were rejected before SMTP was reached at all.
   * In console mode (`SMTP_HOST=console.localhost`) nothing leaves the process
   * and this is still `true` — the mail "succeeded" as far as the app is
   * concerned.
   */
  delivered: boolean;
  /**
   * ISO timestamp of when the mail was handed to the mailer — NOT of when the
   * attempt finished. A failing SMTP server is retried for up to ~30 minutes,
   * and an audit trail should show when the mail was triggered.
   */
  sentAt: string;
};

/**
 * Custom action that runs AFTER an e-mail send attempt.
 *
 * The slot exists so an app can answer "which mails did this person get, and
 * when?" without wrapping the mailer: login links, one-time codes, invitations
 * and every app mail go through the same `smtpService`, so one action here
 * sees all of them — including mails sent by the framework itself, which an
 * app cannot otherwise reach.
 *
 * Observers only. The attempt is over by the time an action runs, so an action
 * that throws is logged and swallowed rather than failing the send for the
 * caller. Keep them to bookkeeping (audit log, statistics, downstream note).
 *
 * The context carries metadata only — no `text`/`html` body. Mail bodies hold
 * magic links, one-time codes and personal data; an action that wants them has
 * them at its own call site anyway, and the framework's own mails are exactly
 * the ones whose bodies should not be copied around.
 */
export type CustomPostEmailSendAction = (
  context: EmailSentContext
) => Promise<void>;

/**
 * Context handed to post-connection actions after a server-to-server
 * connection has been established (cert exchange complete).
 */
export type ConnectionEstablishedContext = {
  connectionId: string;
  /** The local tenant the connection was stored under. */
  localTenantId: string;
  /**
   * The remote tenant id. Mirrored locally with the same id only on a
   * *following* side; on a leading side it refers to a tenant that does not
   * exist locally.
   */
  remoteTenantId: string;
  remoteUrl: string;
  name: string;
  initiatedBy: "local" | "remote";
  /**
   * This side's role for the connection: "leading" owns the data, "following"
   * mirrors the remote leader tenant.
   */
  role: "leading" | "following";
};

/**
 * Custom post-connection action. Fired once a connection is fully established
 * (both `initializeConnection`/`initializeConnectionWithToken` on the initiating
 * side and `acceptConnection` on the accepting side). Lets an app react to
 * onboarding — e.g. a robot reducing itself to the connected tenant — without
 * wrapping the framework's connection routes.
 */
export type CustomPostConnectionAction = (
  ctx: ConnectionEstablishedContext
) => Promise<void> | void;

export type RenderTypeText = {
  type: "text";
};

export type RenderTypeImage = {
  type: "image";
  url: string;
};

export type RenderTypeBox = {
  type: "box";
  severity: "info" | "warning" | "error";
};

export type RenderTypeMarkdown = {
  type: "markdown";
};

// export type RenderTypeForm = {
//   type: "form";
//   definition: GenericFormEntry[];
//   data: { [key: string]: any };
// };

export type RenderType =
  | RenderTypeText
  | RenderTypeImage
  | RenderTypeBox
  | RenderTypeMarkdown;
// | RenderTypeForm;

export type ChatWithTemplateReturn = {
  chatId: string;
  message: {
    role: "user" | "assistant";
    content: string;
  };
  meta: any;
  finished?: boolean;
  render?: RenderType;
};
