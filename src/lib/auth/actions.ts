import type {
  CustomPostEmailChangeAction,
  CustomPostOAuthLoginAction,
  CustomPostRegisterAction,
  CustomPreEmailChangeVerification,
  CustomPreRegisterVerification,
} from "../../types";
import { _GLOBAL_SERVER_CONFIG } from "../../store";
import {
  getEmailDomain,
  getRegistrationDomainForEmail,
} from "../usermanagement/invitations";

/**
 * Pre-register custom verification
 */
export const preRegisterCustomVerifications: CustomPreRegisterVerification[] = [];
export const postRegisterActions: CustomPostRegisterAction[] = [];

/**
 * Register a new server-wide verification
 */
export const registerPreRegisterCustomVerification = (
  verification: CustomPreRegisterVerification
) => {
  preRegisterCustomVerifications.push(verification);
};

/**
 * Thrown when a pre-register verification refuses a sign-up. `reason` is the
 * verification's own `message`, meant to be shown to the user as is.
 */
export class PreRegisterVerificationError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super("Custom verification failed: " + reason);
    this.name = "PreRegisterVerificationError";
    this.reason = reason;
  }
}

const DEFAULT_REFUSAL_REASON = "Registration is not allowed for this address";

/**
 * Does `restrictRegistrationToDomains` allow an account with this address?
 * Always true while the option is off.
 */
export const isEmailDomainAllowed = async (email: string): Promise<boolean> => {
  const allowed = _GLOBAL_SERVER_CONFIG.restrictRegistrationToDomains;
  if (!allowed) return true;
  if (Array.isArray(allowed)) {
    const domain = getEmailDomain(email);
    return domain !== null && allowed.includes(domain);
  }
  return (await getRegistrationDomainForEmail(email)) !== null;
};

/**
 * Check `restrictRegistrationToDomains`, then run all registered pre-register
 * verifications for a new account. Every sign-up path (password, magic link,
 * social login, hanko) calls this BEFORE the user row is written, so a refused
 * address never gets an account and no post-register action runs for it. Without
 * the option and without registered verifications this is a no-op.
 */
export const runPreRegisterVerifications = async (
  email: string,
  meta: any
): Promise<void> => {
  if (!(await isEmailDomainAllowed(email))) {
    throw new PreRegisterVerificationError(DEFAULT_REFUSAL_REASON);
  }
  for (const verification of preRegisterCustomVerifications) {
    const r = await verification(email, meta);
    if (!r.success) {
      throw new PreRegisterVerificationError(
        r.message || DEFAULT_REFUSAL_REASON
      );
    }
  }
};

/**
 * Register a new server-wide post-register action
 */
export const registerPostRegisterAction = (
  action: CustomPostRegisterAction
) => {
  postRegisterActions.push(action);
};

/** Run after every social login, see `CustomPostOAuthLoginAction` */
export const postOAuthLoginActions: CustomPostOAuthLoginAction[] = [];

/** Register a new server-wide action for social logins */
export const registerPostOAuthLoginAction = (
  action: CustomPostOAuthLoginAction
) => {
  postOAuthLoginActions.push(action);
};

/**
 * Hooks of the e-mail change flow (see lib/auth/email-change.ts). Same shape as
 * the register hooks above: the verifications can refuse a request, the actions
 * only observe a completed change.
 */
export const preEmailChangeVerifications: CustomPreEmailChangeVerification[] =
  [];
export const postEmailChangeActions: CustomPostEmailChangeAction[] = [];

/** Register a new server-wide verification for e-mail change requests */
export const registerPreEmailChangeVerification = (
  verification: CustomPreEmailChangeVerification
) => {
  preEmailChangeVerifications.push(verification);
};

/** Register a new server-wide action for confirmed e-mail changes */
export const registerPostEmailChangeAction = (
  action: CustomPostEmailChangeAction
) => {
  postEmailChangeActions.push(action);
};
