// Hono
import { Hono } from "hono";
import { logger } from "hono/logger";
import { cors } from "hono/cors";
import { serveStatic } from "hono/bun";
import {
  authAndSetUsersInfo,
  authOrRedirectToLogin,
} from "./lib/utils/hono-middlewares";
import { ipRestriction } from "hono/ip-restriction";
// DB
import {
  createDatabaseClient,
  waitForDbConnection,
} from "./lib/db/db-connection";
import { initializeFullDbSchema } from "./lib/db/db-schema";
import { initializeCollectionPermissions } from "./lib/db/db-collections";
// Types
import type {
  ServerSpecificConfig,
  SFContextVariables,
} from "./types";
import { getConnInfo } from "hono/bun";
// Utils
import log from "./lib/log";
import { validateAllEnvVariables } from "./lib/utils/env-validate";
import { globalErrorHandler } from "./lib/utils/global-error-handler";
import { withRequestPathGuard } from "./lib/utils/request-path-guard";
import { withStartupGate } from "./lib/utils/startup-gate";
import {
  isExcludedFromPrivateStatic,
  isExcludedFromPublicStatic,
  prepareStaticExclusions,
} from "./lib/utils/static-exclude";
// Registration actions
import {
  registerPostRegisterAction,
  registerPostOAuthLoginAction,
  registerPreRegisterCustomVerification,
  registerPostEmailChangeAction,
  registerPreEmailChangeVerification,
} from "./lib/auth/actions";
import { registerPostConnectionAction } from "./lib/connections/actions";
import { registerPostEmailSendAction } from "./lib/email/actions";
// Routes
import { definePublicUserRoutes } from "./routes/user/public";
import { defineSecuredUserRoutes } from "./routes/user/protected";
import { defineUserSettingsRoutes } from "./routes/user/settings";
import { defineOAuth2Routes } from "./lib/oauth2";
import { defineMcpRoutes } from "./lib/mcp";
import { defineFilesRoutes } from "./routes/tenant/[tenantId]/files";

import aiKnowledgeRoutes from "./routes/tenant/[tenantId]/knowledge";
import aiKnowledgeTextsRoutes from "./routes/tenant/[tenantId]/knowledge/texts";
import aiKnowledgeChunksRoutes from "./routes/tenant/[tenantId]/knowledge/chunks";

import defineTenantRoutes from "./routes/tenant";
import defineTeamRoutes from "./routes/tenant/[tenantId]/teams";
import defineConnectionsRoutes from "./routes/tenant/[tenantId]/connections";
import definePermissionGroupRoutes from "./routes/tenant/[tenantId]/permission-groups";
import defineInvitationRoutes from "./routes/tenant/[tenantId]/invitations";
// import { defineCollectionRoutes } from "./routes/collections";
import defineManageSecretsRoutes from "./routes/tenant/[tenantId]/secrets";
import defineTenantSettingsRoutes from "./routes/tenant/[tenantId]/settings";

import definePingRoute from "./routes/ping";
import defineHealthRoute from "./routes/health";
import defineWebhookRoutes from "./routes/tenant/[tenantId]/webhooks";
import defineAdminRoutes from "./routes/admin";
import defineSearchInOrganisationRoutes from "./routes/tenant/[tenantId]/search";
import defineJobRoutes from "./routes/tenant/[tenantId]/jobs";
import defineDocsRoutes from "./routes/docs";
import defineWhatsAppRoutes from "./routes/communiation/wa";
import defineNotificationRoutes from "./routes/user/notifications";
import { addMessageToAllAdmins } from "./lib/notifications";
// Jobs
import { defineJob, startJobQueue } from "./lib/jobs";
import { logAiConfiguration } from "./lib/ai";
import { knowledgeIngestJobRegister } from "./lib/knowledge/ingestion-jobs";
import {
  summaryJobRegister,
  sweepStaleSummaries,
} from "./lib/knowledge/summaries";
import { reEmbedJobRegister } from "./lib/knowledge/re-embed";
import { textEmbeddingJobRegister } from "./lib/knowledge/knowledge-text-embedding-backfill";
import { webhookDeliveryJobRegister } from "./lib/webhooks/delivery-job";
import { isAiEnabled } from "./lib/ai";
// Cron
import scheduler from "./lib/cron";
import { cleanupExpiredFiles } from "./lib/knowledge/knowledge-text-files";
import {
  registerPostProcessor,
  registerPostProcessorResolver,
} from "./lib/knowledge/parsing/post-processors";
// Store
import { _GLOBAL_SERVER_CONFIG, setGlobalServerConfig } from "./store";

/**
 * services
 */
import { smtpService } from "./lib/email";
import { getMetaIpAddresses } from "./lib/communication/whatsapp/whitelist";
import { defineLicenseRoutes, licenseManager } from "./license-service";
import { initServerKeysIfNeeded } from "./lib/connections/init-server-keys";
import { initRedisCache } from "./lib/utils/redis-cache";
//import { logApiRoutes } from "./lib/utils/log-api-routes";

/**
 * MAIN FUNCTION
 * Define the server and start it
 *
 * Will take a configuration from the App
 * and merge the config with the default values
 * and validate the .ENV variables
 * and create the database client
 * and register the cron jobs
 * and initialize the caches
 * and start the job queue
 * start the server
 */
export const defineServer = (config: ServerSpecificConfig) => {
  setGlobalServerConfig(config);
  console.log("Global server config:", JSON.stringify(_GLOBAL_SERVER_CONFIG));

  /**
   * validate .ENV variables
   */
  validateAllEnvVariables(config.customEnvVariablesToCheckOnStartup ?? []);

  /**
   * Create database client
   */
  initializeFullDbSchema(config.customDbSchema ?? {});
  initializeCollectionPermissions(config.customCollectionPermissions ?? {});
  createDatabaseClient(config.customDbSchema);

  /**
   * Register all custom knowledge post processors
   */
  if (config.customPostProcessors) {
    config.customPostProcessors.forEach((processor) => {
      registerPostProcessor(processor);
    });
  }

  /**
   * Register all custom post-processor resolvers (dynamic name → processor,
   * e.g. tenant-scoped `agent:<uuid>` processors resolved from the DB).
   */
  if (config.customPostProcessorResolvers) {
    config.customPostProcessorResolvers.forEach((resolver) => {
      registerPostProcessorResolver(resolver);
    });
  }

  /**
   * Register all custom cron jobs
   */
  if (config.customCronJobs) {
    config.customCronJobs.forEach((cronJob) => {
      scheduler.registerTask(cronJob.name, cronJob.schedule, cronJob.handler);
    });
  }

  /**
   * Built-in cleanup of expired files (orphaned wiki images etc.).
   * Weekly by default; override the schedule via config.fileCleanupCron
   * (standard Linux cron syntax).
   */
  scheduler.registerTask(
    "expired-files-cleanup",
    config.fileCleanupCron ?? "0 3 * * 0",
    async () => {
      await cleanupExpiredFiles();
    }
  );

  /**
   * debounced knowledge page-summary sweeper. Runs every minute and enqueues
   * summary jobs for pages that have been stale AND quiet for the configured
   * window. Only registered when a global LLM is configured (AI_PROVIDER set);
   * with no LLM the whole feature is inert. Override the schedule via
   * config.knowledgeSummarySweepCron.
   */
  if (isAiEnabled()) {
    scheduler.registerTask(
      "knowledge-summary-sweeper",
      config.knowledgeSummarySweepCron ?? "* * * * *",
      async () => {
        await sweepStaleSummaries();
      }
    );
  }

  /**
   * Init the main Hono app
   */
  const app = new Hono<{ Variables: SFContextVariables }>();
  // Central error boundary: passes HTTPException through, logs + 500s the rest.
  // Makes per-handler try/catch wrappers obsolete.
  app.onError(globalErrorHandler);
  app.use(logger());
  if (config.useConsoleLogger) {
    console.log("Using console logger");
    app.use(logger());
  }

  /**
   * Register custom pre-register verifications
   * These are used to verify something about the user before registering
   */
  if (config.customPreRegisterCustomVerifications) {
    config.customPreRegisterCustomVerifications.forEach((verification) => {
      registerPreRegisterCustomVerification(verification);
    });
  }

  /**
   * Register custom post-register actions
   * These are used to perform actions after the user has registered
   */
  if (config.customPostRegisterActions) {
    config.customPostRegisterActions.forEach((action) => {
      registerPostRegisterAction(action);
    });
  }
  config.customPostOAuthLoginActions?.forEach(registerPostOAuthLoginAction);

  /**
   * Register the hooks of the e-mail change flow
   * Verifications can refuse a requested address, actions observe a confirmed
   * change (see lib/auth/email-change.ts).
   */
  if (config.customPreEmailChangeVerifications) {
    config.customPreEmailChangeVerifications.forEach((verification) => {
      registerPreEmailChangeVerification(verification);
    });
  }
  if (config.customPostEmailChangeActions) {
    config.customPostEmailChangeActions.forEach((action) => {
      registerPostEmailChangeAction(action);
    });
  }

  /**
   * Register the observers of the outgoing mail stream.
   * Fired after every send attempt, the framework's own login, verification
   * and invitation mails included (see lib/email/actions.ts).
   */
  if (config.customPostEmailSendActions) {
    config.customPostEmailSendActions.forEach((action) => {
      registerPostEmailSendAction(action);
    });
  }

  /**
   * Register custom post-connection actions
   * Fired after a server-to-server connection has been established.
   */
  if (config.customPostConnectionActions) {
    config.customPostConnectionActions.forEach((action) => {
      registerPostConnectionAction(action);
    });
  }

  /**
   * MCP servers (Model Context Protocol endpoints at the domain root).
   * Registered BEFORE the global CORS middleware on purpose: cors()
   * short-circuits OPTIONS preflights, and MCP clients are cross-origin web
   * apps that are not in `allowedOrigins` — the MCP paths carry their own,
   * permissive CORS policy.
   */
  defineMcpRoutes(app, config.mcpServers);

  /**
   * Adds CORS Middleware
   */
  console.log("Allowed origins:", _GLOBAL_SERVER_CONFIG.allowedOrigins);
  app.use(
    "/*",
    cors({
      origin: _GLOBAL_SERVER_CONFIG.allowedOrigins,
    })
  );

  /**
   * Licencing routes
   */
  defineLicenseRoutes(app);

  /**
   * Adds a ping endpoint to have a simple health check
   * and check if the server has external internet access
   */
  definePingRoute(app, _GLOBAL_SERVER_CONFIG.basePath);

  /**
   * Adds health endpoints at the root path
   * - GET /health         public liveness probe (Coolify / docker)
   * - GET /health/detail  authenticated readiness probe (DB / SMTP / job queue)
   */
  defineHealthRoute(app);

  /**
   * Initialize internal caches after DB is connected and register the
   * remaining routes. Requests are held back by the startup gate until this
   * settles: Hono's router accepts no routes once it has served a request.
   */
  const initialization = waitForDbConnection().then(async () => {
    licenseManager.init();

    // Initialize Redis cache for JWT token validation
    initRedisCache();

    // Initialize server keys (must exist exactly once)
    try {
      await initServerKeysIfNeeded();
    } catch (error) {
      console.error("Error initializing server keys:", error);
      // Don't fail server startup if server keys init fails
    }

    const isLicenseValid = await licenseManager.isValid();

    if (isLicenseValid) {
      console.log("License check was valid! Starting server...");

      /**
       * Adds admin routes
       */
      defineAdminRoutes(app, _GLOBAL_SERVER_CONFIG.basePath);

      /**
       * Adds user routes for profile, register, login, logout, etc.
       */
      definePublicUserRoutes(app, _GLOBAL_SERVER_CONFIG.basePath);
      defineSecuredUserRoutes(app, _GLOBAL_SERVER_CONFIG.basePath);
      defineUserSettingsRoutes(app, _GLOBAL_SERVER_CONFIG.basePath);
      defineNotificationRoutes(app, _GLOBAL_SERVER_CONFIG.basePath);

      /**
       * OAuth2 / OIDC Authorization Server (opt-in via config.oauth2.enabled).
       * Registers discovery (.well-known), the public flow (/oauth/*) and the
       * tenant-admin client management routes. No-op when disabled.
       */
      defineOAuth2Routes(app, _GLOBAL_SERVER_CONFIG.basePath);

      /**
       * Adds tenant routes
       */
      defineTenantRoutes(app, _GLOBAL_SERVER_CONFIG.basePath);
      defineTenantSettingsRoutes(app, _GLOBAL_SERVER_CONFIG.basePath);
      defineTeamRoutes(app, _GLOBAL_SERVER_CONFIG.basePath);
      definePermissionGroupRoutes(app, _GLOBAL_SERVER_CONFIG.basePath);
      defineInvitationRoutes(app, _GLOBAL_SERVER_CONFIG.basePath);
      defineSearchInOrganisationRoutes(app, _GLOBAL_SERVER_CONFIG.basePath);
      defineConnectionsRoutes(app, _GLOBAL_SERVER_CONFIG.basePath);

      /**
       * Adds collection routes

      * will give simple CRUD endpoints for defined collections
      */
      // dropping this for now!
      // defineCollectionRoutes(app, _GLOBAL_SERVER_CONFIG.basePath);

      /**
       * Adds files routes
       * will give simple CRUD endpoints to store and retrieve files from DB or S3
       */
      defineFilesRoutes(app, _GLOBAL_SERVER_CONFIG.basePath);

      /**
       * Adds routes to manage secrets
       * Secrets are used to store sensitive information like API keys, etc.
       */
      defineManageSecretsRoutes(app, _GLOBAL_SERVER_CONFIG.basePath);

      /**
       * Adds routes to manage webhooks
       * Webhooks are used to trigger actions from external sources
       */
      defineWebhookRoutes(app, _GLOBAL_SERVER_CONFIG.basePath);

      /**
       * Adds all AI specific routes
       * - prompt templates
       * - fine-tuning
       * - knowledge
       * - chat
       */

      aiKnowledgeRoutes(app, _GLOBAL_SERVER_CONFIG.basePath);
      aiKnowledgeTextsRoutes(app, _GLOBAL_SERVER_CONFIG.basePath);
      aiKnowledgeChunksRoutes(app, _GLOBAL_SERVER_CONFIG.basePath);

      /**
       * Add communication routes
       */

      if (_GLOBAL_SERVER_CONFIG.useWhatsApp) {
        // Awaited so the routes are in place before the startup gate opens.
        await getMetaIpAddresses().then((ips) => {
          app.use(
            _GLOBAL_SERVER_CONFIG.basePath + "/communication/wa/*",
            ipRestriction(
              getConnInfo,
              {
                denyList: [],
                allowList: ["*"], // ips,
              },
              async (remote, c) => {
                log.debug(`Blocking access from ${remote.addr}`);
                return c.text(`Blocking access from ${remote.addr}`, 403);
              }
            )
          );
          // console.log("restricting whatsapp endpoints to ips:", ips);
          defineWhatsAppRoutes(app, _GLOBAL_SERVER_CONFIG.basePath);
        });
      }

      /**
       * Adds docs routes
       */
      defineDocsRoutes(app, _GLOBAL_SERVER_CONFIG.basePath);

      /**
       * Adds custom routes from customHonoApps (without auth)
       * These routes are public and do not require authentication
       */
      if (config.customHonoApps) {
        config.customHonoApps.forEach(({ baseRoute, app: customApp }) => {
          const honoApp = new Hono<{
            Variables: SFContextVariables;
          }>();
          honoApp.onError(globalErrorHandler);

          // Register routes without global auth middleware
          customApp(honoApp);

          app.route(_GLOBAL_SERVER_CONFIG.basePath + baseRoute, honoApp);
        });
      }

      /**
       * Adds custom routes from customHonoAppsWithAuth (with auth)
       * These routes are protected by default and require authentication
       * Security by design: All routes in customHonoAppsWithAuth are protected
       */
      if (config.customHonoAppsWithAuth) {
        config.customHonoAppsWithAuth.forEach(({ baseRoute, app: customApp }) => {
          const honoApp = new Hono<{
            Variables: SFContextVariables;
          }>();
          honoApp.onError(globalErrorHandler);

          // Apply global auth middleware to all routes
          honoApp.use("/*", authAndSetUsersInfo);

          // Register routes
          customApp(honoApp);

          app.route(_GLOBAL_SERVER_CONFIG.basePath + baseRoute, honoApp);
        });
      }

      /**
       * Adds static private data routes
       * folder ./static/
       * will be served only to authenticated users
       */
      const staticPrivateDataPath = config.staticPrivateDataPath ?? "./static";
      log.debug(`Static private data path:", ${staticPrivateDataPath}`);

      /**
       * Subtrees of that folder the deployment hands out without a login (see
       * `staticPrivateExclude`) — for bundles that authenticate themselves with
       * a bearer token and would otherwise be redirected away before their own
       * code runs. Resolved once here; the guard only compares.
       */
      const staticPrivateExclusions = prepareStaticExclusions(
        config.staticPrivateExclude
      );
      if (staticPrivateExclusions.length > 0) {
        log.debug(
          `Static private exclusions (served without login): ${staticPrivateExclusions
            .map((segments) => "/static/" + segments.join("/"))
            .join(", ")}`
        );
      }

      app.use(
        "/static/*",
        async (c, next) => {
          // The auth middleware is skipped for excluded subtrees; the static
          // handler behind it still only serves what is on disk.
          if (isExcludedFromPrivateStatic(c.req.path, staticPrivateExclusions)) {
            return next();
          }
          return authOrRedirectToLogin(c, next);
        },
        serveStatic({
          root: staticPrivateDataPath,
          rewriteRequestPath: (path) => path.replace(/^\/static/, "/"),
        })
      );

      /**
       * Adds static public data routes
       * folder ./public/
       * will be served to all users without authentication
       */
      const staticPublicDataPath = config.staticPublicDataPath ?? "./public";
      log.debug(`Static public data path: ${staticPublicDataPath}`);

      /**
       * Subtrees of that folder the consumer wants withheld on this instance
       * (see `staticPublicExclude`). Resolved once here; the guard in front of
       * the static handler only compares.
       */
      const staticPublicExclusions = prepareStaticExclusions(
        config.staticPublicExclude
      );
      if (staticPublicExclusions.length > 0) {
        log.debug(
          `Static public exclusions: ${staticPublicExclusions
            .map((segments) => "/" + segments.join("/"))
            .join(", ")}`
        );
        app.use("/*", async (c, next) => {
          if (isExcludedFromPublicStatic(c.req.path, staticPublicExclusions)) {
            return c.notFound();
          }
          return next();
        });
      }

      app.use(
        "/*",
        serveStatic({
          root: staticPublicDataPath,
          rewriteRequestPath: (path) => path.replace(/^\/public/, "/"),
        })
      );

      /**
       * Register job handlers and start the job queue.
       *
       * The framework ships built-in handlers (e.g. document ingestion, which
       * powers the async knowledge routes) that must always be available, so
       * the queue is started unconditionally unless the consumer explicitly
       * disables it via `disableJobQueue` (e.g. when running a dedicated worker
       * process). Consumer-provided `jobHandlers` are registered on top.
       */
      logAiConfiguration();

      const builtInJobHandlers = [
        knowledgeIngestJobRegister,
        summaryJobRegister,
        reEmbedJobRegister,
        textEmbeddingJobRegister,
        webhookDeliveryJobRegister,
      ];
      const allJobHandlers = [
        ...builtInJobHandlers,
        ...(config.jobHandlers ?? []),
      ];
      allJobHandlers.forEach((jobHandler) => {
        log.debug(`Registering job handler: ${jobHandler.type}`);
        defineJob(jobHandler.type, jobHandler.handler);
      });
      if (!config.disableJobQueue) {
        log.debug("Starting job queue...");
        startJobQueue();
      } else {
        log.debug(
          "Job queue disabled via config.disableJobQueue; async jobs will not be processed by this instance."
        );
      }

      /**
       * Register job routes
       */
      defineJobRoutes(app, _GLOBAL_SERVER_CONFIG.basePath);

      /**
       * Send server restart notification to all admins/owners
       */
      try {
        const now = new Date();
        const timeString = now.toLocaleString("de-DE", {
          timeZone: "Europe/Berlin",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
        });
        await addMessageToAllAdmins(
          `Das System wurde neu gestartet (${timeString}).`,
          "info"
        );
        console.log(`Server restart notification sent to all admins at ${timeString}`);
      } catch (error) {
        console.error("Failed to send server restart notification:", error);
        // Don't fail server startup if notification fails
      }

      // Log all registered endpoints
      // logApiRoutes(app);
    } else {
      console.log("License check was invalid! Please check your license key.");
    }
  });
  initialization.catch((error) => {
    console.error(
      "Server initialization failed; serving the routes registered so far:",
      error
    );
  });

  const tlsCertPath = process.env.TLS_CERT_PATH;
  const tlsKeyPath = process.env.TLS_KEY_PATH;
  let tls: { cert: ReturnType<typeof Bun.file>; key: ReturnType<typeof Bun.file> } | undefined;
  if (tlsCertPath && tlsKeyPath) {
    const certFile = Bun.file(tlsCertPath);
    const keyFile = Bun.file(tlsKeyPath);
    if (certFile.size > 0 && keyFile.size > 0) {
      tls = { cert: certFile, key: keyFile };
      console.log(`HTTPS enabled (cert=${tlsCertPath}, key=${tlsKeyPath})`);
    } else {
      console.error(
        `TLS_CERT_PATH/TLS_KEY_PATH set but files missing or empty (cert=${tlsCertPath}, key=${tlsKeyPath}) — falling back to HTTP`
      );
    }
  }

  return {
    idleTimeout: 255,
    port: config.port ?? 3000,
    ...(config.maxRequestBodySize ? { maxRequestBodySize: config.maxRequestBodySize } : {}),
    // Malformed paths are refused here, in front of the whole app — including
    // the static mounts above, which would otherwise turn a NUL byte into a
    // logged 500. See request-path-guard.ts.
    // Until initialization has settled, the startup gate answers instead of
    // the app (see startup-gate.ts).
    fetch: withRequestPathGuard(withStartupGate(app.fetch, initialization)),
    ...(tls ? { tls } : {}),
  };
};

/**
 * Export all needed types for the customer App
 */
export * from "./types";

/**
 * Export impersonation: session JWTs in which an actor acts as another user
 * (RFC 8693 `act` claim, exposed as `c.get("actor")` by the auth middleware).
 */
export {
  createImpersonationSession,
  isImpersonated,
  forbidDuringImpersonation,
  DEFAULT_IMPERSONATION_EXPIRES_IN,
} from "./lib/auth/impersonation";

/**
 * Export the resource system for composable CRUD resources
 */
export * from "./lib/resource";

/**
 * Export the central AI access layer (text generation).
 * Provider is selected via AI_PROVIDER (default "none").
 */
export {
  isAiEnabled,
  getAiProvider,
  getStandardModel,
  getModel,
  assertAiConfigured,
  generateText,
  generateStructured,
  logAiConfiguration,
  AiNotConfiguredError,
} from "./lib/ai";
export {
  AI_PROVIDER,
  DEFAULT_AI_PROVIDER,
  EMBEDDING_PROVIDER,
  DEFAULT_EMBEDDING_PROVIDER,
} from "./lib/ai/types";
export type { AiProviderId, EmbeddingProviderId } from "./lib/ai/types";

/**
 * Export knowledge page-summary controls and per-tenant knowledge config.
 */
export {
  SUMMARY_JOB_TYPE,
  DEFAULT_SUMMARY_DEBOUNCE_MINUTES,
  processSummaryForPage,
  generatePageSummary,
  buildSummaryInput,
  computeSummaryContentHash,
  sweepStaleSummaries,
  enqueueSummaryBackfill,
} from "./lib/knowledge/summaries";

/**
 * Export re-embedding controls (embedding model/provider changes).
 */
export {
  RE_EMBED_JOB_TYPE,
  findKnowledgeEntriesNeedingReEmbed,
  reEmbedKnowledgeEntry,
  enqueueReEmbedding,
} from "./lib/knowledge/re-embed";
export { getConfiguredEmbeddingModelId } from "./lib/knowledge/embedding";

/**
 * Export the organisation-wide embedding switch (there is no per-page one).
 */
export {
  KNOWLEDGE_EMBEDDING_SETTING_KEY,
  getTenantEmbeddingEnabled,
  getTenantEmbeddingEnabledSafe,
  getEmbeddingProviderStatus,
  getKnowledgeEmbeddingSettings,
  setTenantEmbeddingEnabled,
} from "./lib/knowledge/knowledge-embedding-settings";
export {
  TEXT_EMBEDDING_JOB_TYPE,
  textEmbeddingJobRegister,
  findKnowledgeTextsNeedingEmbedding,
  countKnowledgeTextsNeedingEmbedding,
  enqueueKnowledgeTextEmbeddingBackfill,
} from "./lib/knowledge/knowledge-text-embedding-backfill";
export type {
  TextEmbeddingJobMetadata,
  EnqueueEmbeddingBackfillResult,
} from "./lib/knowledge/knowledge-text-embedding-backfill";
export type {
  KnowledgeEmbeddingSetting,
  KnowledgeEmbeddingSettingsState,
  EmbeddingProviderStatus,
  SetKnowledgeEmbeddingResult,
} from "./lib/knowledge/knowledge-embedding-settings";
export {
  getKnowledgeTenantConfig,
  setKnowledgeTenantConfig,
  DEFAULT_PAGE_TYPES,
  DEFAULT_STATUSES,
} from "./lib/knowledge/knowledge-config";
export type {
  KnowledgeTenantConfig,
  KnowledgeAttributeDefinition,
  KnowledgePageTypeStyle,
} from "./lib/knowledge/knowledge-config";

/**
 * Export facet validation helpers.
 */
export {
  validateFacetsForWrite,
  FacetValidationError,
} from "./lib/knowledge/facets";
export type { FacetFilters } from "./lib/knowledge/facets";
export { getUsedAttributeValues } from "./lib/knowledge/knowledge-texts";

/**
 * Export the knowledge context-economy helpers.
 */
export {
  resolvePageByTitle,
  listRecentChanges,
  getPagesBatch,
  appendToKnowledgeText,
} from "./lib/knowledge/knowledge-text-agent";
export type {
  RecentChangesOptions,
  BatchReadOptions,
  AppendResult,
} from "./lib/knowledge/knowledge-text-agent";

/**
 * Export the knowledge overview.
 */
export { getKnowledgeOverview } from "./lib/knowledge/knowledge-overview";
export type { KnowledgeOverview } from "./lib/knowledge/knowledge-overview";

/**
 * Export heading-addressing helpers and enriched search types.
 */
export {
  getPageOutline,
  readPageSection,
} from "./lib/knowledge/knowledge-text-sections";
export type {
  OutlineHeading,
  PageSection,
} from "./lib/knowledge/knowledge-text-sections";
export type {
  SearchFilters,
  KnowledgeTextSearchResult,
  KnowledgeTextSearchMode,
} from "./lib/knowledge/knowledge-text-search";

/**
 * Export all services for the customer App
 */
export { log };
export { smtpService };
export const GLOBAL_SERVER_CONFIG = _GLOBAL_SERVER_CONFIG;
export { connectionsService } from "./lib/connections";
export {
  registerPostProcessor,
  registerPostProcessorResolver,
  getAllPostProcessors,
  applyPostProcessors,
} from "./lib/knowledge/parsing/post-processors";
export type {
  PostProcessor,
  PostProcessorInput,
  PostProcessorOutput,
  PostProcessorResolver,
  ApplyPostProcessorsResult,
} from "./lib/knowledge/parsing/post-processors";
export {
  splitDocumentIntoChunks,
} from "./lib/knowledge/chunking";
export type { ChunkingStrategy } from "./lib/knowledge/chunking";
export {
  splitTextIntoSectionsOrChunks,
} from "./lib/knowledge/splitter";
export {
  smartSplitTextIntoSectionsOrChunks,
} from "./lib/knowledge/smart-splitter";
export {
  computeSourceHash,
  isSourceUnchanged,
  SOURCE_HASH_ALGORITHM,
} from "./lib/knowledge/source-hash";
