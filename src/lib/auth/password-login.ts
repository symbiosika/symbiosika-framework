/**
 * Switch for the classic e-mail + password login.
 *
 * Apps that must only allow passwordless logins (magic link, e-mail code,
 * passkey, social login) set `disablePasswordLogin: true` in `defineServer()`.
 * Every password flow then refuses: login, registration with a password,
 * forgot/reset password and changing the own password. Checked both in the
 * routes and in `LocalAuth`, so a custom route cannot slip past it.
 */
import { _GLOBAL_SERVER_CONFIG } from "../../store";

export class PasswordLoginDisabledError extends Error {
  constructor() {
    super("Password login is disabled on this server");
    this.name = "PasswordLoginDisabledError";
  }
}

export const isPasswordLoginEnabled = (): boolean =>
  _GLOBAL_SERVER_CONFIG.disablePasswordLogin !== true;

/** Throws `PasswordLoginDisabledError` when password login is switched off. */
export const assertPasswordLoginEnabled = (): void => {
  if (!isPasswordLoginEnabled()) {
    throw new PasswordLoginDisabledError();
  }
};
