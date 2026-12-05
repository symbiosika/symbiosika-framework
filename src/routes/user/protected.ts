/**
 * Routes that a user can interact with himself.
 * These routes are secured by JWT.
 * These routes are note protected by the RegEx PermissionChecker since the scope is only the user itself.
 */

import { isPasswordLoginEnabled } from "../../lib/auth/password-login";
import type { SymbiosikaFrameworkHonoApp } from "../../types";
import { HTTPException } from "hono/http-exception";
import {
  tenantInvitationsSelectSchema,
  tenants,
  tenantsSelectSchema,
  usersRestrictedSelectSchema,
} from "../../lib/db/db-schema";
import {
  authAndSetUsersInfo,
  checkUserPermission,
} from "../../lib/utils/hono-middlewares";
import {
  forbidDuringImpersonation,
  getSessionActorInfo,
} from "../../lib/auth/impersonation";
import { setAuthCookies } from "../../lib/auth/auth-cookies";
import { _GLOBAL_SERVER_CONFIG } from "../../store";
import {
  addTenantMember,
  createTenant,
  dropUserFromTenant,
  getLastTenant,
  getTenantMemberRole,
  getUserTenants,
  setLastTenant,
} from "../../lib/usermanagement/tenants";
import {
  dropUserFromTeam,
  getTeamsByUser,
} from "../../lib/usermanagement/teams";
import * as v from "valibot";
import {
  LocalAuth,
  userHasPassword,
  verifyUserPassword,
} from "../../lib/auth";
import { describeRoute } from "hono-openapi";
import { resolver, validator } from "hono-openapi";
import {
  getUserByEmail,
  getUserById,
  updateUser,
} from "../../lib/usermanagement/user";
import { getUsersTenantInvitations } from "../../lib/usermanagement/invitations";
import { RESPONSES } from "../../lib/responses";
import {
  createApiToken,
  listApiTokensForUser,
  revokeApiToken,
} from "../../lib/auth/token-auth";
import {
  getUserProfileImage,
  upsertUserProfileImage,
} from "../../lib/usermanagement/profile-image";
import { validateScope } from "../../lib/utils/validate-scope";
import { availableScopes } from "../../lib/auth/available-scopes";
import { sendValidationPin, validatePhoneNumber } from "../../lib/auth/phone";
import {
  cancelEmailChangeRequest,
  getPendingEmailChangeRequest,
  requestEmailChange,
} from "../../lib/auth/email-change";
import {
  isPasskeysEnabledForLocalAuth,
  passkeyRegistrationOptions,
  passkeyRegistrationVerify,
  listPasskeysForUser,
  deletePasskeyForUser,
  passkeyStepUpOptions,
  passkeyStepUpVerify,
  assertPasskeyManagementAllowed,
} from "../../lib/auth/passkeys";
import {
  SESSION_AUTH_METHODS,
  getRequestSessionAuthContext,
} from "../../lib/auth/session-auth";

/**
 * Define the payment routes
 */
export function defineSecuredUserRoutes(
  app: SymbiosikaFrameworkHonoApp,
  API_BASE_PATH: string
) {
  /**
   * Get the own user
   */
  app.get(
    API_BASE_PATH + "/user/me",
    authAndSetUsersInfo,
    describeRoute({
      tags: ["user"],
      summary: "Get the own user",
      responses: {
        200: {
          description: "Successful response",
          content: {
            "application/json": {
              schema: resolver(
                v.object({
                  ...usersRestrictedSelectSchema.entries,
                  // set during impersonation: who acts as this user
                  actor: v.nullable(
                    v.object({
                      id: v.string(),
                      email: v.string(),
                      firstname: v.nullable(v.string()),
                      surname: v.nullable(v.string()),
                    })
                  ),
                  sessionExpiresAt: v.nullable(v.string()),
                  // How the current session was authenticated; null for
                  // tokens without a session (API/external tokens). Use it to
                  // show or hide passkey-gated UI — the server still enforces
                  // the gate itself via `requirePasskeyStepUp`.
                  sessionAuth: v.nullable(
                    v.object({
                      method: v.picklist(SESSION_AUTH_METHODS),
                      authenticatedAt: v.nullable(v.string()),
                      passkeyVerifiedAt: v.nullable(v.string()),
                    })
                  ),
                })
              ),
            },
          },
        },
      },
    }),
    validateScope("user:read"),
    async (c) => {
      try {
        // check if id is set
        const uid = c.get("usersId");
        const user = await getUserById(uid);
        const [{ actor, sessionExpiresAt }, sessionAuth] = await Promise.all([
          getSessionActorInfo(c),
          getRequestSessionAuthContext(c),
        ]);

        return c.json({ ...user, actor, sessionExpiresAt, sessionAuth });
      } catch (err) {
        throw new HTTPException(500, {
          message: "Error getting user: " + err,
        });
      }
    }
  );

  /**
   * Update the own user
   */
  app.put(
    API_BASE_PATH + "/user/me",
    authAndSetUsersInfo,
    describeRoute({
      tags: ["user"],
      summary: "Update the own user",
      responses: {
        200: {
          description: "Successful response",
          content: {
            "application/json": {
              schema: resolver(usersRestrictedSelectSchema),
            },
          },
        },
      },
    }),
    validateScope("user:write"),
    validator(
      "json",
      v.object({
        firstname: v.optional(v.string()),
        surname: v.optional(v.string()),
        gender: v.optional(v.nullable(v.string())),
        salutation: v.optional(v.nullable(v.string())),
        image: v.optional(v.nullable(v.string())),
        lastTenantId: v.optional(v.nullable(v.string())),
        phoneNumber: v.optional(v.nullable(v.string())),
        mobilePhone: v.optional(v.nullable(v.string())),
      })
    ),
    async (c) => {
      try {
        // ensure to get only the allowed fields
        const {
          firstname,
          surname,
          gender,
          salutation,
          image,
          lastTenantId,
          phoneNumber,
          mobilePhone,
        } = c.req.valid("json");
        await updateUser(c.get("usersId"), {
          firstname,
          surname,
          gender,
          salutation,
          image,
          lastTenantId,
          phoneNumber,
          mobilePhone,
        });
        const user = await getUserById(c.get("usersId"));
        return c.json(user);
      } catch (err) {
        throw new HTTPException(500, {
          message: "Error updating user: " + err,
        });
      }
    }
  );

  /**
   * Upload/Update profile image
   */
  app.post(
    API_BASE_PATH + "/user/profile-image",
    authAndSetUsersInfo,
    checkUserPermission,
    describeRoute({
      tags: ["users"],
      summary: "Upload or update user profile image",
      responses: {
        200: {
          description: "Successful response",
          content: {
            "application/json": {
              schema: resolver(
                v.object({
                  success: v.boolean(),
                  message: v.string(),
                })
              ),
            },
          },
        },
      },
    }),
    validateScope("user:write"),
    validator(
      "form",
      v.object({
        file: v.any(),
      })
    ),
    async (c) => {
      try {
        const userId = c.get("usersId");
        const form = c.req.valid("form");
        const file = form.file;

        if (!file) {
          throw new HTTPException(400, { message: "No file provided" });
        }
        await upsertUserProfileImage(userId, file);

        return c.json({
          success: true,
          message: "Profile image set successfully",
        });
      } catch (err) {
        throw new HTTPException(400, { message: err + "" });
      }
    }
  );

  /**
   * Get user profile image
   */
  app.get(
    API_BASE_PATH + "/user/profile-image",
    authAndSetUsersInfo,
    checkUserPermission,
    describeRoute({
      tags: ["users"],
      summary: "Get user profile image",
      responses: {
        200: {
          description: "Successful response",
        },
      },
    }),
    validateScope("user:read"),
    async (c) => {
      try {
        const userId = c.get("usersId");
        // Get the profile image from database
        const image = await getUserProfileImage(userId);
        return new Response(image.file, {
          status: 200,
          headers: {
            "Content-Type": image.contentType,
          },
        });
      } catch (err) {
        throw new HTTPException(400, { message: err + "" });
      }
    }
  );

  /**
   * A "setup" route that will give the use the possibility to setup the first tenant
   * if the user has no tenant yet.
   */
  app.post(
    API_BASE_PATH + "/user/setup",
    authAndSetUsersInfo,
    describeRoute({
      tags: ["user"],
      summary:
        "Setup the user's first tenant. Can throw an error if the user already has an tenant and this is not allowed",
      responses: {
        200: {
          description: "Successful response",
          content: {
            "application/json": {
              schema: resolver(tenantsSelectSchema),
            },
          },
        },
      },
    }),
    validateScope("user:write"),
    validator(
      "json",
      v.object({
        tenantName: v.string(),
      })
    ),
    async (c) => {
      try {
        const userId = c.get("usersId");
        // check if user has an tenant
        // with the setup-endpoint a user can only register his first tenant if he has no tenant yet
        const tenants = await getUserTenants(userId);
        if (tenants.length > 0) {
          return c.json({ state: "already-setup" });
        }
        const parsed = c.req.valid("json");
        const tenant = await createTenant({
          name: parsed.tenantName,
        });
        await addTenantMember(tenant.id, userId, "admin");
        await setLastTenant(userId, tenant.id);

        return c.json(tenant);
      } catch (err) {
        throw new HTTPException(500, {
          message: "Error creating tenant: " + err,
        });
      }
    }
  );

  /**
   * Request a change of the own email address.
   *
   * Nothing is written to the account here: the new address first has to be
   * proven by clicking the link that is mailed to it (see the public
   * /user/email-change/* routes). The old address gets a heads-up mail.
   */
  app.post(
    API_BASE_PATH + "/user/me/email-change",
    authAndSetUsersInfo,
    forbidDuringImpersonation,
    describeRoute({
      tags: ["user"],
      summary: "Request a change of the own email address",
      description:
        "Creates a pending email change and sends a confirmation link to the new address. The address is only stored once that link is confirmed.",
      responses: {
        200: {
          description: "Successful response",
          content: {
            "application/json": {
              schema: resolver(
                v.object({
                  success: v.boolean(),
                  newEmail: v.string(),
                  expiresAt: v.string(),
                })
              ),
            },
          },
        },
      },
    }),
    validateScope("user:write"),
    validator(
      "json",
      v.object({
        newEmail: v.pipe(v.string(), v.email()),
        // Optional confirmation of the current password. Enforced whenever the
        // account has one, so a stolen session alone cannot move the account
        // to an attacker's mailbox.
        password: v.optional(v.string()),
      })
    ),
    async (c) => {
      const userId = c.get("usersId");
      const { newEmail, password } = c.req.valid("json");

      const user = await getUserById(userId);
      if (!user) {
        throw new HTTPException(404, { message: "User not found" });
      }

      // Password holders must re-authenticate. Accounts without a local
      // password (social login, passkey-only, magic-link-only) cannot, so for
      // them possession of the new mailbox is the only proof – which is
      // exactly what the confirmation link establishes.
      if (await userHasPassword(userId)) {
        if (!password) {
          throw new HTTPException(400, {
            message: "Password is required to change the email address",
          });
        }
        const valid = await verifyUserPassword(userId, password);
        if (!valid) {
          throw new HTTPException(401, { message: "Invalid password" });
        }
      }

      try {
        const request = await requestEmailChange(userId, newEmail);
        return c.json({
          success: true,
          newEmail: request.newEmail,
          expiresAt: request.expiresAt,
        });
      } catch (err) {
        // The messages thrown by requestEmailChange are user-facing by design
        // (invalid address, unchanged address, address already in use).
        throw new HTTPException(400, { message: err + "" });
      }
    }
  );

  /**
   * Get the own pending email change request (if any)
   */
  app.get(
    API_BASE_PATH + "/user/me/email-change",
    authAndSetUsersInfo,
    describeRoute({
      tags: ["user"],
      summary: "Get the own pending email change request",
      responses: {
        200: {
          description: "Successful response",
          content: {
            "application/json": {
              schema: resolver(
                v.object({
                  pending: v.boolean(),
                  newEmail: v.optional(v.string()),
                  expiresAt: v.optional(v.string()),
                  createdAt: v.optional(v.string()),
                })
              ),
            },
          },
        },
      },
    }),
    validateScope("user:read"),
    async (c) => {
      const request = await getPendingEmailChangeRequest(c.get("usersId"));
      if (!request) {
        return c.json({ pending: false });
      }
      return c.json({
        pending: true,
        newEmail: request.newEmail,
        expiresAt: request.expiresAt,
        createdAt: request.createdAt,
      });
    }
  );

  /**
   * Cancel the own pending email change request
   */
  app.delete(
    API_BASE_PATH + "/user/me/email-change",
    authAndSetUsersInfo,
    describeRoute({
      tags: ["user"],
      summary: "Cancel the own pending email change request",
      responses: {
        200: {
          description: "Successful response",
          content: {
            "application/json": {
              schema: resolver(
                v.object({ success: v.boolean(), cancelled: v.number() })
              ),
            },
          },
        },
      },
    }),
    validateScope("user:write"),
    async (c) => {
      const cancelled = await cancelEmailChangeRequest(c.get("usersId"));
      return c.json({ success: true, cancelled });
    }
  );

  /**
   * Change the own password
   */
  app.put(
    API_BASE_PATH + "/user/me/password",
    authAndSetUsersInfo,
    forbidDuringImpersonation,
    describeRoute({
      tags: ["user"],
      summary: "Change the own password",
      responses: {
        200: {
          description: "Successful response",
        },
      },
    }),
    validateScope("user:write"),
    validator(
      "json",
      v.object({
        oldPassword: v.string(),
        newPassword: v.string(),
      })
    ),
    async (c) => {
      if (!isPasswordLoginEnabled()) {
        throw new HTTPException(403, {
          message: "Password login is disabled on this server",
        });
      }
      try {
        const userId = c.get("usersId");
        const user = await getUserById(userId);
        if (!user) {
          throw new HTTPException(404, { message: "User not found" });
        }
        const { oldPassword, newPassword } = c.req.valid("json");
        await LocalAuth.changePassword(user.email, oldPassword, newPassword);
        return c.json(RESPONSES.SUCCESS);
      } catch (err) {
        throw new HTTPException(500, {
          message: "Error changing password: " + err,
        });
      }
    }
  );

  /**
   * Get the user's tenants
   */
  app.get(
    API_BASE_PATH + "/user/tenants",
    authAndSetUsersInfo,
    describeRoute({
      tags: ["user", "tenants"],
      summary: "Get the user's tenants",
      responses: {
        200: {
          description: "Successful response",
          content: {
            "application/json": {
              schema: resolver(
                v.array(
                  v.object({
                    tenantId: v.string(),
                    name: v.string(),
                    role: v.string(),
                  })
                )
              ),
            },
          },
        },
      },
    }),
    validateScope("user:read"),
    async (c) => {
      try {
        const userId = c.get("usersId");
        const tenants = await getUserTenants(userId);
        return c.json(tenants);
      } catch (err) {
        throw new HTTPException(500, {
          message: "Error getting user tenants: " + err,
        });
      }
    }
  );

  /**
   * Get all pending invitations for my user
   */
  app.get(
    API_BASE_PATH + "/user/tenants/invitations",
    authAndSetUsersInfo,
    describeRoute({
      tags: ["invitations"],
      summary: "Get all pending invitations for my user",
      responses: {
        200: {
          description: "Successful response",
          content: {
            "application/json": {
              schema: resolver(v.array(tenantInvitationsSelectSchema)),
            },
          },
        },
      },
    }),
    validateScope("user:read"),
    async (c) => {
      try {
        const userId = c.get("usersId");
        const invitations = await getUsersTenantInvitations(userId);
        return c.json(invitations);
      } catch (err) {
        throw new HTTPException(500, {
          message: "Error getting invitations: " + err,
        });
      }
    }
  );

  /**
   * Drop the membership of a user itself from an tenant
   */
  app.delete(
    API_BASE_PATH + "/user/tenant/:tenantId/membership",
    authAndSetUsersInfo,
    describeRoute({
      tags: ["user", "tenants"],
      summary: "Drop the membership of the user itself from an tenant",
      responses: {
        200: { description: "Successful response" },
      },
    }),
    validateScope("user:write"),
    validator(
      "param",
      v.object({
        tenantId: v.string(),
      })
    ),
    async (c) => {
      const userId = c.get("usersId");
      const { tenantId } = c.req.valid("param");
      try {
        await dropUserFromTenant(userId, tenantId);
        return c.json(RESPONSES.SUCCESS);
      } catch (err) {
        throw new HTTPException(500, {
          message: "Error dropping user from tenant: " + err,
        });
      }
    }
  );

  /**
   * Get the user's teams
   */
  app.get(
    API_BASE_PATH + "/user/tenant/:tenantId/teams",
    authAndSetUsersInfo,
    describeRoute({
      tags: ["user", "teams"],
      summary: "Get the user's teams",
      responses: {
        200: {
          description: "Successful response",
          content: {
            "application/json": {
              schema: resolver(
                v.array(
                  v.object({
                    teamId: v.string(),
                    name: v.string(),
                    role: v.string(),
                  })
                )
              ),
            },
          },
        },
      },
    }),
    validateScope("user:read"),
    validator(
      "param",
      v.object({
        tenantId: v.string(),
      })
    ),
    async (c) => {
      try {
        const userId = c.get("usersId");
        const { tenantId } = c.req.valid("param");
        const teams = await getTeamsByUser(userId, tenantId);
        return c.json(teams);
      } catch (err) {
        throw new HTTPException(500, {
          message: "Error getting user teams: " + err,
        });
      }
    }
  );

  /**
   * Drop the membership of the user itself from a team
   */
  app.delete(
    API_BASE_PATH + "/user/tenant/:tenantId/teams/:teamId/membership",
    authAndSetUsersInfo,
    describeRoute({
      tags: ["user", "teams"],
      summary: "Drop the membership of the user itself from a team",
      responses: {
        200: {
          description: "Successful response",
        },
      },
    }),
    validateScope("user:write"),
    validator(
      "param",
      v.object({
        teamId: v.string(),
      })
    ),
    async (c) => {
      try {
        const userId = c.get("usersId");
        const { teamId } = c.req.valid("param");
        await dropUserFromTeam(userId, teamId);
        return c.json(RESPONSES.SUCCESS);
      } catch (err) {
        throw new HTTPException(500, {
          message: "Error dropping user from team: " + err,
        });
      }
    }
  );

  /**
   * Get the user's last tenant
   */
  app.get(
    API_BASE_PATH + "/user/last-tenant",
    authAndSetUsersInfo,
    describeRoute({
      tags: ["user"],
      summary: "Get the user's last tenant",
      responses: {
        200: {
          description: "Successful response",
          content: {
            "application/json": {
              schema: resolver(
                v.object({
                  userId: v.string(),
                  lastOrganisationId: v.string(),
                  tenantName: v.string(),
                })
              ),
            },
          },
        },
      },
    }),
    validateScope("user:read"),
    async (c) => {
      try {
        const userId = c.get("usersId");
        const tenant = await getLastTenant(userId);
        return c.json(tenant);
      } catch (err) {
        throw new HTTPException(500, {
          message: "Error getting last tenant: " + err,
        });
      }
    }
  );

  /**
   * Set the user's last tenant
   */
  app.put(
    API_BASE_PATH + "/user/last-tenant",
    authAndSetUsersInfo,
    describeRoute({
      tags: ["user"],
      summary: "Set the user's last tenant",
      responses: {
        200: {
          description: "Successful response",
          content: {
            "application/json": {
              schema: resolver(
                v.object({
                  userId: v.string(),
                  lastTenantId: v.string(),
                })
              ),
            },
          },
        },
      },
    }),
    validateScope("user:write"),
    validator(
      "json",
      v.object({
        tenantId: v.string(),
      })
    ),
    async (c) => {
      try {
        const userId = c.get("usersId");
        const tenantId = c.req.valid("json").tenantId;
        const result = await setLastTenant(userId, tenantId);
        return c.json(result);
      } catch (err) {
        throw new HTTPException(500, {
          message: "Error setting last tenant: " + err,
        });
      }
    }
  );

  /**
   * Search for users by email address
   */
  app.get(
    API_BASE_PATH + "/user/search",
    authAndSetUsersInfo,
    describeRoute({
      tags: ["user"],
      summary: "Search for users by email address in the whole Application",
      responses: {
        200: {
          description: "Successful response",
          content: {
            "application/json": {
              schema: resolver(
                v.object({
                  id: v.string(),
                  email: v.string(),
                  firstname: v.string(),
                  surname: v.string(),
                })
              ),
            },
          },
        },
      },
    }),
    validateScope("user:read"),
    validator(
      "query",
      v.object({
        email: v.string(),
      })
    ),
    async (c) => {
      try {
        const email = c.req.valid("query").email;
        const u = await getUserByEmail(email);
        return c.json({
          id: u.id,
          email: u.email,
          firstname: u.firstname,
          surname: u.surname,
        });
      } catch (err) {
        throw new HTTPException(500, {
          message: "Error getting user by email: " + err,
        });
      }
    }
  );

  /**
   * Refresh the own token
   */
  app.get(
    API_BASE_PATH + "/user/refresh-token",
    authAndSetUsersInfo,
    // A refresh would turn the short impersonation token into a regular
    // full-length session without the actor.
    forbidDuringImpersonation,
    describeRoute({
      tags: ["user"],
      summary: "Refresh the own token",
      responses: {
        200: {
          description: "Successful response",
          content: {
            "application/json": {
              schema: resolver(
                v.object({
                  token: v.string(),
                  expiresAt: v.string(),
                })
              ),
            },
          },
        },
      },
    }),
    validateScope("user:read"),
    async (c) => {
      try {
        const userId = c.get("usersId");
        // require a new token. Only a valid logged in user can get this endpoint
        const newTokenData = await LocalAuth.refreshToken(
          userId,
          c.get("sessionId")
        );
        setAuthCookies(c, newTokenData.token);
        return c.json(newTokenData);
      } catch (error) {
        throw new HTTPException(401, {
          message: "Token-Refresh fehlgeschlagen: " + error,
        });
      }
    }
  );

  /**
   * Get all available scopes for creating a new API token
   */
  app.get(
    API_BASE_PATH + "/user/api-tokens/available-scopes",
    authAndSetUsersInfo,
    describeRoute({
      tags: ["user", "api-tokens"],
      summary: "Get all available scopes for creating a new API token",
      responses: {
        200: {
          description: "Successful response",
          content: {
            "application/json": {
              schema: resolver(
                v.object({
                  all: v.array(v.string()),
                })
              ),
            },
          },
        },
      },
    }),
    validateScope("user:read"),
    async (c) => {
      return c.json(availableScopes);
    }
  );

  /**
   * Create a new API token
   */
  app.post(
    API_BASE_PATH + "/user/api-tokens",
    authAndSetUsersInfo,
    forbidDuringImpersonation,
    describeRoute({
      tags: ["user", "api-tokens"],
      summary:
        "Create a new API token for the authenticated user. Set expiredIn in minutes.",
      responses: {
        200: {
          description: "Successful response",
          content: {
            "application/json": {
              schema: resolver(
                v.object({
                  token: v.string(),
                })
              ),
            },
          },
        },
      },
    }),
    validateScope("user:write"),
    validator(
      "json",
      v.object({
        name: v.string(),
        scopes: v.array(v.string()),
        expiresIn: v.optional(v.number()),
        tenantId: v.string(),
      })
    ),
    async (c) => {
      try {
        const userId = c.get("usersId");
        const { name, scopes, expiresIn, tenantId } = c.req.valid("json");

        // check if user is part of that tenant. would throw an error if not
        await getTenantMemberRole(tenantId, userId);

        const result = await createApiToken({
          name,
          userId,
          tenantId,
          scopes,
          expiresIn,
        });

        return c.json(result);
      } catch (err) {
        throw new HTTPException(500, {
          message: err + "",
        });
      }
    }
  );

  /**
   * List all API tokens for the authenticated user
   */
  app.get(
    API_BASE_PATH + "/user/api-tokens",
    authAndSetUsersInfo,
    describeRoute({
      tags: ["user", "api-tokens"],
      summary: "List all API tokens for the authenticated user",
      responses: {
        200: {
          description: "Successful response",
          content: {
            "application/json": {
              schema: resolver(
                v.array(
                  v.object({
                    id: v.string(),
                    name: v.string(),
                    scopes: v.array(v.string()),
                    lastUsed: v.optional(v.string()),
                    expiresAt: v.optional(v.string()),
                    createdAt: v.string(),
                    tenantId: v.string(),
                  })
                )
              ),
            },
          },
        },
      },
    }),
    validateScope("user:read"),
    async (c) => {
      try {
        const userId = c.get("usersId");
        const tokens = await listApiTokensForUser(userId);
        return c.json(tokens);
      } catch (err) {
        throw new HTTPException(500, {
          message: "Error listing API tokens: " + err,
        });
      }
    }
  );

  /**
   * Revoke (delete) an API token
   */
  app.delete(
    API_BASE_PATH + "/user/api-tokens/:tokenId",
    authAndSetUsersInfo,
    describeRoute({
      tags: ["user", "api-tokens"],
      summary: "Revoke (delete) an API token",
      responses: {
        200: {
          description: "Successful response",
        },
      },
    }),
    validateScope("user:write"),
    validator(
      "param",
      v.object({
        tokenId: v.string(),
      })
    ),
    async (c) => {
      try {
        const userId = c.get("usersId");
        const { tokenId } = c.req.valid("param");

        await revokeApiToken(tokenId, userId);
        return c.json(RESPONSES.SUCCESS);
      } catch (err) {
        throw new HTTPException(500, {
          message: "Error revoking API token: " + err,
        });
      }
    }
  );

  /**
   * Start phone number validation by sending a PIN code via WhatsApp
   */
  app.post(
    API_BASE_PATH + "/user/start-phone-validation",
    authAndSetUsersInfo,
    describeRoute({
      tags: ["user"],
      summary:
        "Start phone number validation process by sending a PIN code via WhatsApp",
      responses: {
        200: {
          description: "Successful response",
          content: {
            "application/json": {
              schema: resolver(
                v.object({
                  message: v.string(),
                })
              ),
            },
          },
        },
      },
    }),
    validateScope("user:write"),
    async (c) => {
      try {
        const userId = c.get("usersId");
        const result = await sendValidationPin(userId);
        return c.json(result);
      } catch (err) {
        throw new HTTPException(500, {
          message: "Error starting phone validation: " + err,
        });
      }
    }
  );

  /**
   * Validate phone number with PIN
   */
  app.get(
    API_BASE_PATH + "/user/validate-phone",
    authAndSetUsersInfo,
    describeRoute({
      tags: ["user"],
      summary: "Validate phone number with PIN",
      responses: {
        200: {
          description: "Successful response",
          content: {
            "application/json": {
              schema: resolver(
                v.object({
                  success: v.boolean(),
                  message: v.string(),
                })
              ),
            },
          },
        },
      },
    }),
    validateScope("user:write"),
    validator(
      "query",
      v.object({
        pin: v.string(),
      })
    ),
    async (c) => {
      try {
        const userId = c.get("usersId");
        const { pin } = c.req.valid("query");

        const result = await validatePhoneNumber(userId, pin);
        return c.json(result);
      } catch (err) {
        throw new HTTPException(500, {
          message: "Error validating phone number: " + err,
        });
      }
    }
  );

  /**
   * WebAuthn: begin registering a passkey for the signed-in user
   */
  app.post(
    API_BASE_PATH + "/user/passkey/registration/options",
    authAndSetUsersInfo,
    forbidDuringImpersonation,
    describeRoute({
      tags: ["user"],
      summary: "Begin passkey registration",
      responses: {
        200: { description: "PublicKeyCredentialCreationOptions + challenge token" },
      },
    }),
    validateScope("user:write"),
    async (c) => {
      if (!isPasskeysEnabledForLocalAuth()) {
        throw new HTTPException(404, { message: "Passkeys are not enabled" });
      }
      // Outside the try: its 403 step_up_required must reach the client as is.
      await assertPasskeyManagementAllowed(c, c.get("usersId"), "add");
      try {
        const userId = c.get("usersId");
        const r = await passkeyRegistrationOptions(c, userId);
        return c.json({
          options: r.options,
          challengeToken: r.challengeToken,
        });
      } catch (err) {
        throw new HTTPException(400, {
          message: "Passkey registration failed: " + err,
        });
      }
    }
  );

  /**
   * WebAuthn: finish registering a passkey
   */
  app.post(
    API_BASE_PATH + "/user/passkey/registration/verify",
    authAndSetUsersInfo,
    forbidDuringImpersonation,
    describeRoute({
      tags: ["user"],
      summary: "Complete passkey registration",
      responses: {
        200: { description: "Success" },
      },
    }),
    validateScope("user:write"),
    validator(
      "json",
      v.object({
        challengeToken: v.string(),
        credential: v.any(),
        nickname: v.optional(v.string()),
      })
    ),
    async (c) => {
      if (!isPasskeysEnabledForLocalAuth()) {
        throw new HTTPException(404, { message: "Passkeys are not enabled" });
      }
      // Checked again here: this is where the credential is stored.
      await assertPasskeyManagementAllowed(c, c.get("usersId"), "add");
      try {
        const userId = c.get("usersId");
        const body = c.req.valid("json");
        const r = await passkeyRegistrationVerify(c, userId, {
          challengeToken: body.challengeToken,
          credential: body.credential,
          nickname: body.nickname,
        });
        return c.json(r);
      } catch (err) {
        throw new HTTPException(400, {
          message: "Passkey registration failed: " + err,
        });
      }
    }
  );

  /**
   * Passkey step-up, part 1: WebAuthn request options for the current session.
   * Call this when a route answered 403 `{ error: "step_up_required" }`.
   */
  app.post(
    API_BASE_PATH + "/user/passkey/step-up/options",
    authAndSetUsersInfo,
    // The actor cannot prove to be the account owner.
    forbidDuringImpersonation,
    describeRoute({
      tags: ["user"],
      summary: "Begin passkey step-up (re-verification) for the current session",
      responses: {
        200: {
          description: "PublicKeyCredentialRequestOptions + challenge token",
        },
      },
    }),
    validateScope("user:write"),
    async (c) => {
      if (!isPasskeysEnabledForLocalAuth()) {
        throw new HTTPException(404, { message: "Passkeys are not enabled" });
      }
      try {
        const r = await passkeyStepUpOptions(
          c,
          c.get("usersId"),
          c.get("sessionId")
        );
        return c.json({
          options: r.options,
          challengeToken: r.challengeToken,
        });
      } catch (err) {
        throw new HTTPException(400, {
          message: "Passkey step-up failed: " + err,
        });
      }
    }
  );

  /**
   * Passkey step-up, part 2: verify the assertion. Marks the current session
   * as passkey-verified (`sessionAuth.passkeyVerifiedAt`); retry the original
   * request afterwards.
   */
  app.post(
    API_BASE_PATH + "/user/passkey/step-up/verify",
    authAndSetUsersInfo,
    forbidDuringImpersonation,
    describeRoute({
      tags: ["user"],
      summary: "Complete passkey step-up for the current session",
      responses: {
        200: {
          description: "Success",
          content: {
            "application/json": {
              schema: resolver(
                v.object({
                  verified: v.literal(true),
                  passkeyVerifiedAt: v.string(),
                })
              ),
            },
          },
        },
      },
    }),
    validateScope("user:write"),
    validator(
      "json",
      v.object({
        challengeToken: v.string(),
        credential: v.any(),
      })
    ),
    async (c) => {
      if (!isPasskeysEnabledForLocalAuth()) {
        throw new HTTPException(404, { message: "Passkeys are not enabled" });
      }
      try {
        const body = c.req.valid("json");
        const r = await passkeyStepUpVerify(
          c,
          c.get("usersId"),
          c.get("sessionId"),
          { challengeToken: body.challengeToken, credential: body.credential }
        );
        return c.json(r);
      } catch (err) {
        throw new HTTPException(400, {
          message: "Passkey step-up failed: " + err,
        });
      }
    }
  );

  /**
   * List passkeys for the signed-in user
   */
  app.get(
    API_BASE_PATH + "/user/passkeys",
    authAndSetUsersInfo,
    describeRoute({
      tags: ["user"],
      summary: "List registered passkeys",
      responses: {
        200: { description: "Passkey metadata list" },
      },
    }),
    validateScope("user:read"),
    async (c) => {
      if (!isPasskeysEnabledForLocalAuth()) {
        throw new HTTPException(404, { message: "Passkeys are not enabled" });
      }
      try {
        const rows = await listPasskeysForUser(c.get("usersId"));
        return c.json({ passkeys: rows });
      } catch (err) {
        throw new HTTPException(500, {
          message: "Error listing passkeys: " + err,
        });
      }
    }
  );

  /**
   * Remove a passkey
   */
  app.delete(
    API_BASE_PATH + "/user/passkeys/:passkeyId",
    authAndSetUsersInfo,
    forbidDuringImpersonation,
    describeRoute({
      tags: ["user"],
      summary: "Delete a passkey",
      responses: {
        200: { description: "Deleted" },
      },
    }),
    validateScope("user:write"),
    validator(
      "param",
      v.object({
        passkeyId: v.string(),
      })
    ),
    async (c) => {
      if (!isPasskeysEnabledForLocalAuth()) {
        throw new HTTPException(404, { message: "Passkeys are not enabled" });
      }
      await assertPasskeyManagementAllowed(c, c.get("usersId"), "delete");
      try {
        const { passkeyId } = c.req.valid("param");
        await deletePasskeyForUser(c.get("usersId"), passkeyId);
        return c.json(RESPONSES.SUCCESS);
      } catch (err) {
        throw new HTTPException(400, {
          message: "Could not delete passkey: " + err,
        });
      }
    }
  );
}
