import { eq, and, isNull } from "drizzle-orm";
import { assertPasswordLoginEnabled } from "./password-login";
import {
  invitationCodes,
  tenantMembers,
  users,
  type UserSelectBasic,
} from "../db/db-schema";
import { getDb } from "../db/db-connection";
import {
  createUserSession,
  recordUserLogin,
  revokeSession,
  revokeAllSessionsForUser,
} from "./sessions";
import jwt from "jsonwebtoken";
import {
  sendMagicLink as sendMagicLinkImpl,
  sendVerificationEmail,
  verifyEmail,
  verifyMagicLink,
  sendResetPasswordLink,
} from "./magic-link";
import { _GLOBAL_SERVER_CONFIG } from "../../store";
import { runPreRegisterVerifications, postRegisterActions } from "./actions";
import log from "../log";
import { addTenantMember } from "../usermanagement/tenants";
import { updateUser } from "../usermanagement/user";
import {
  acceptAllPendingInvitationsForTenantMember,
  getPendingInvitationsForEmail,
  getRegistrationDomainForEmail,
  joinRegistrationDomainTenant,
} from "../usermanagement/invitations";
import { normalizeEmail } from "../utils/email";
import { getSessionAuthContext, type SessionAuthInit } from "./session-auth";

// JWT_PRIVATE_KEY will be set by the key generation utility in hono-middlewares.ts
const JWT_PRIVATE_KEY = process.env.JWT_PRIVATE_KEY || "";

/**
 * Hashes a password
 */
export const saltAndHashPassword = async (
  password: string
): Promise<string> => {
  const hash = await Bun.password.hash(password);
  return hash;
};

/**
 * Gets a user from the database
 */
const getUserFromDb = async (
  rawEmail: string,
  password: string,
  sendMailIfUserNotVerified = true
): Promise<{
  id: string;
  email: string;
  emailVerified: boolean;
  password: string | null;
  firstname: string;
  surname: string;
}> => {
  const email = normalizeEmail(rawEmail);
  // no-role-check necessary here
  try {
    const user = await getDb()
      .select({
        id: users.id,
        email: users.email,
        emailVerified: users.emailVerified,
        password: users.password,
        firstname: users.firstname,
        surname: users.surname,
      })
      .from(users)
      .where(eq(users.email, email));

    if (!user[0] || !user[0].password) {
      throw "user not found";
    }

    if (!user[0].emailVerified) {
      // send verification email again
      if (sendMailIfUserNotVerified) {
        await sendVerificationEmail(email);
      }
      throw "Email is not verified.";
    }

    const isMatch = await Bun.password.verify(password, user[0].password + "");

    if (isMatch) {
      return user[0];
    } else {
      throw "passwords do not match";
    }
  } catch (error) {
    console.log(error);
    throw error;
  }
};

/**
 * Sets a user in the database
 */
const setUserInDb = async (
  rawEmail: string,
  password: string,
  sendMailAfterRegister: boolean
) => {
  const email = normalizeEmail(rawEmail);
  const hash = await saltAndHashPassword(password);

  const user = await getDb()
    .insert(users)
    .values({
      email: email,
      password: hash,
      firstname: "",
      surname: "",
      extUserId: "",
      salt: "",
      emailVerified: false,
    })
    .returning()
    .catch(() => {
      throw "This email address is already in use.";
    });

  // send verification email. no need to wait for it
  if (sendMailAfterRegister) {
    sendVerificationEmail(email).catch((err) => {
      throw "Error sending verification email. " + err;
    });
  }

  if (!user[0]) {
    throw new Error("Failed to set user in database");
  }
  return user[0];
};

/**
 * Generates a JWT for a user
 */
export const generateJwt = async (
  user: {
    id: string;
    email: string;
    firstname: string;
    surname: string;
  },
  expiresIn: number,
  additionalClaims?: Record<string, any>
) => {
  const claims = {
    email: user.email,
    sub: user.id,
    symbiosika: { roles: [] },
    ...additionalClaims,
  };

  const token = jwt.sign(claims, JWT_PRIVATE_KEY, { expiresIn });

  return {
    token,
    expiresAt: new Date(Date.now() + expiresIn * 1000),
  };
};

/**
 * Issues a JWT for a user login and creates a matching server-side session.
 *
 * The session id is embedded as the `sid` claim; the middleware validates it on
 * every request, which is what makes the token revocable (logout / password
 * reset) before it expires. Use this for every interactive login flow
 * (password, passkey, magic link, OAuth). Stateless service tokens (API tokens,
 * server connections) must keep using `generateJwt` directly.
 *
 * `additionalClaims` are embedded as-is (e.g. the `act` claim of an
 * impersonation session, see impersonation.ts).
 *
 * Every call counts as a login and updates `users.lastLoginAt` — except
 * impersonation sessions (`act` claim) and calls with `recordLogin: false`
 * (token refresh, which only rotates an existing login).
 */
export const generateUserSessionJwt = async (
  user: {
    id: string;
    email: string;
    firstname: string;
    surname: string;
  },
  expiresIn: number = _GLOBAL_SERVER_CONFIG.jwtExpiresAfter,
  additionalClaims?: Record<string, any>,
  options: {
    recordLogin?: boolean;
    /**
     * How the user authenticated (stored on the session, see session-auth.ts).
     * Omitted → "unknown", which never satisfies a step-up requirement.
     */
    auth?: SessionAuthInit;
  } = {}
) => {
  // An impersonation session must never inherit the target's (or anyone's)
  // auth proof: it is always recorded as such, without passkey verification.
  const auth: SessionAuthInit = additionalClaims?.act
    ? { authMethod: "impersonation" }
    : (options.auth ?? { authMethod: "unknown" });
  const { sid, expiresAt } = await createUserSession(
    user.id,
    expiresIn,
    auth
  );
  // An impersonation session (`act` claim) is not a login of the user.
  if (options.recordLogin !== false && !additionalClaims?.act) {
    await recordUserLogin(user.id);
  }
  // `sid` goes last so additional claims can never point the token at a
  // different session.
  const { token } = await generateJwt(user, expiresIn, {
    ...additionalClaims,
    sid,
  });
  return { token, expiresAt, sid };
};

/**
 * Creates a JWT and session for an existing user (e.g. passkey login).
 */
export const createJwtSessionForUserId = async (
  userId: string,
  auth?: SessionAuthInit
) => {
  const user = await getDb()
    .select({
      id: users.id,
      email: users.email,
      firstname: users.firstname,
      surname: users.surname,
    })
    .from(users)
    .where(eq(users.id, userId));
  if (!user[0]) {
    throw new Error("User not found");
  }
  const { token, expiresAt } = await generateUserSessionJwt(
    user[0],
    undefined,
    undefined,
    { auth }
  );
  return {
    token,
    expiresAt,
    user: user[0],
  };
};

/**
 * Checks if a user exists and creates a session
 */
const checkAndCreateSession = async (
  email: string,
  password: string,
  sendVerificationEmail = true
) => {
  const user = await getUserFromDb(email, password, sendVerificationEmail);

  const { token, expiresAt } = await generateUserSessionJwt(
    user,
    undefined,
    undefined,
    { auth: { authMethod: "password" } }
  );
  return { token, expiresAt };
};

/**
 * Sets a new password for a user
 */
const setNewPassword = async (userId: string, newPassword: string) => {
  const hash = await saltAndHashPassword(newPassword);

  const updatedUser = await getDb()
    .update(users)
    .set({ password: hash })
    .where(eq(users.id, userId))
    .returning();

  if (updatedUser.length === 0) {
    throw "User not found";
  }

  // Security: a password change invalidates every existing login session, so a
  // leaked/forgotten token can no longer be used (covers forgot-password reset
  // and "log out everywhere" on change).
  await revokeAllSessionsForUser(userId);

  return updatedUser[0];
};

/**
 * Changes a password for a user
 */
const changePassword = async (
  email: string,
  oldPassword: string,
  newPassword: string
) => {
  try {
    // Verify old password first
    const user = await getUserFromDb(email, oldPassword);
    // If verification successful, set new password
    return await setNewPassword(user.id, newPassword);
  } catch (error) {
    throw error;
  }
};

/**
 * Does the account have a local password set?
 *
 * Users created through a social login, a passkey or the magic-link flow have
 * none, so flows that ask for a password confirmation (e.g. the e-mail change)
 * must not demand one from them.
 */
export const userHasPassword = async (userId: string): Promise<boolean> => {
  const rows = await getDb()
    .select({ password: users.password })
    .from(users)
    .where(eq(users.id, userId));
  const password = rows[0]?.password;
  return !!password && password.length > 0;
};

/**
 * Verify a plaintext password against the stored hash of an account.
 *
 * Unlike `LocalAuth.authorize` this keys on the user id (not the address) and
 * returns a boolean instead of throwing, so it can be used as a step-up check
 * inside an already authenticated request. It also does not trigger the
 * "resend verification mail" side effect of the login path.
 */
export const verifyUserPassword = async (
  userId: string,
  password: string
): Promise<boolean> => {
  const rows = await getDb()
    .select({ password: users.password })
    .from(users)
    .where(eq(users.id, userId));
  const stored = rows[0]?.password;
  if (!stored) {
    return false;
  }
  return await Bun.password.verify(password, stored);
};

/**
 * Check if a general invitation code is valid
 * This will check if there are any general invitation codes and if the provided code is valid
 * If the code is valid, it will return the tenantId to set if a tenant is provided
 */
export const checkGeneralInvitationCode = async (
  code: string | undefined
): Promise<{
  usedInvitationCode: boolean;
  check: boolean;
  setTenantId: string | null;
}> => {
  const codes = await getDb()
    .select()
    .from(invitationCodes)
    .where(eq(invitationCodes.isActive, true));

  if (codes.length === 0) {
    return { usedInvitationCode: false, check: true, setTenantId: null }; // no general invitation codes active, so we can register without one
  } else if (!code) {
    throw "No invitation code provided but is required";
  } else {
    const found = codes.find((c) => c.code === code);
    if (!found) {
      throw "Invitation code not found";
    }
    return {
      usedInvitationCode: true,
      check: true,
      setTenantId: found.tenantId,
    };
  }
};

/**
 * Local authentication
 */
export const LocalAuth = {
  async authorize(email: string, password: string) {
    assertPasswordLoginEnabled();
    return await getUserFromDb(email, password);
  },

  async register(
    rawEmail: string,
    password: string,
    sendVerificationEmail: boolean,
    meta: {
      invitationCode?: string;
      customRegisterData?: Record<string, any>;
      [key: string]: any;
    }
  ) {
    assertPasswordLoginEnabled();
    const email = normalizeEmail(rawEmail);
    log.info(`Registering user: ${email}`);

    // go through all pre-register custom verifications
    await runPreRegisterVerifications(email, meta);

    // check if the user has pending invitations
    const { invitedInTenantIds } = await getPendingInvitationsForEmail(email);

    // an address of a cleared registration domain needs no invitation code
    const registrationDomain = await getRegistrationDomainForEmail(email);

    // check if we can register without an invitation code
    // then we can skip the invitation code check
    let firstTenantId: string | null = null;
    if (invitedInTenantIds.length < 1 && !registrationDomain) {
      const { usedInvitationCode, setTenantId } =
        await checkGeneralInvitationCode(meta?.invitationCode);
      firstTenantId = setTenantId;
    }

    // add user to db
    const user = await setUserInDb(email, password, sendVerificationEmail);
    if (!user) {
      throw new Error("Failed to register user");
    }
    log.info(`New user registered: ${user.id}`);

    // persist custom register data on the user row for later processing
    // by post-register actions (the post-register action callbacks also
    // receive the meta object directly, but we still persist it so that
    // downstream code / asynchronous flows can access it later).
    if (meta?.customRegisterData && typeof meta.customRegisterData === "object") {
      await getDb()
        .update(users)
        .set({ meta: { customRegisterData: meta.customRegisterData } })
        .where(eq(users.id, user.id));
    }

    // check if an tenant was provided via invitation code
    if (firstTenantId) {
      // check if the tenant has already members
      const members = await getDb()
        .select()
        .from(tenantMembers)
        .where(eq(tenantMembers.tenantId, firstTenantId));

      let role: "member" | "owner" = "member";
      if (!members[0]) {
        role = "owner";
      }
      await addTenantMember(firstTenantId, user.id, role);
      await updateUser(user.id, {
        lastTenantId: firstTenantId,
      });
    }

    // accept all pending invitations if there are any
    if (invitedInTenantIds.length > 0) {
      for (const tenantId of invitedInTenantIds) {
        await acceptAllPendingInvitationsForTenantMember(user.id, tenantId);
      }
    }

    // join the tenant the registration domain points at (if any). Runs after
    // the invitations, so an invited role always wins over the domain rule.
    if (registrationDomain) {
      await joinRegistrationDomainTenant(user.id, registrationDomain);
    }

    // go through all post-register actions (meta is forwarded for custom per-user data)
    for (const action of postRegisterActions) {
      log.info(`Running post-register action`);
      await action(user.id, user.email, meta);
    }

    return user;
  },

  async login(email: string, password: string, sendVerificationEmail = true) {
    assertPasswordLoginEnabled();
    return await checkAndCreateSession(email, password, sendVerificationEmail);
  },

  async loginWithMagicLink(token: string) {
    return await verifyMagicLink(token);
  },

  async sendMagicLink(
    email: string,
    redirectUrl?: string,
    createUserIfMissing: boolean = false,
    invitationCode?: string,
    customRegisterData?: Record<string, any>,
    template?: string,
    firstname?: string,
    surname?: string
  ) {
    return await sendMagicLinkImpl(
      email,
      redirectUrl,
      createUserIfMissing,
      invitationCode,
      customRegisterData,
      template,
      firstname,
      surname
    );
  },

  async sendVerificationEmail(email: string) {
    return await sendVerificationEmail(email);
  },

  async verifyEmail(token: string) {
    return await verifyEmail(token);
  },

  async setNewPassword(userId: string, newPassword: string) {
    assertPasswordLoginEnabled();
    return await setNewPassword(userId, newPassword);
  },

  async changePassword(
    email: string,
    oldPassword: string,
    newPassword: string
  ) {
    assertPasswordLoginEnabled();
    return await changePassword(email, oldPassword, newPassword);
  },

  async refreshToken(userId: string, currentSid?: string) {
    const user = await getDb()
      .select({
        id: users.id,
        email: users.email,
        firstname: users.firstname,
        surname: users.surname,
      })
      .from(users)
      .where(eq(users.id, userId));
    if (!user[0]) {
      throw "User not found";
    }
    // Rotate the session: the refreshed token gets a new session and the old
    // one is revoked, so a refresh truly replaces the previous token. The new
    // session keeps the login's auth context (method, login time, passkey
    // proof) — a refresh is not a new authentication, so it neither loses nor
    // gains a step-up. Without a (valid) current session there is nothing to
    // carry over: the new session is "unknown" and satisfies no step-up.
    const previous = currentSid
      ? await getSessionAuthContext(currentSid, userId)
      : null;
    if (previous?.method === "impersonation") {
      // Also blocked by the route; never turn an impersonation into a login.
      throw "Cannot refresh an impersonation session";
    }
    const auth: SessionAuthInit = previous
      ? {
          authMethod: previous.method,
          authenticatedAt: previous.authenticatedAt ?? undefined,
          passkeyVerifiedAt: previous.passkeyVerifiedAt,
        }
      : { authMethod: "unknown" };
    const { token, expiresAt } = await generateUserSessionJwt(
      user[0],
      undefined,
      undefined,
      { recordLogin: false, auth }
    );
    if (currentSid) {
      await revokeSession(currentSid);
    }
    return { token, expiresAt };
  },

  async forgotPasswort(rawEmail: string, sendWelcomeText = false) {
    assertPasswordLoginEnabled();
    const email = normalizeEmail(rawEmail);
    // Look up the user but never reveal whether the address exists — returning
    // a different result / error for unknown emails enables account
    // enumeration. Only send the reset link when the user actually exists.
    const user = await getDb()
      .select({
        id: users.id,
        email: users.email,
      })
      .from(users)
      .where(eq(users.email, email));
    if (user && user.length > 0) {
      await sendResetPasswordLink(email, sendWelcomeText).catch((err) => {
        // Log server-side; do not surface to the caller (avoids enumeration).
        log.error("Error sending reset password link: " + err);
      });
    }
    return { message: "Reset password link has been sent to your email." };
  },
};
