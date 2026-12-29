/**
 * TLS certificate verification for PostgreSQL connections.
 *
 * Historically the framework connected with `rejectUnauthorized: false`, i.e.
 * the server certificate was never checked and a man-in-the-middle could read
 * or alter all database traffic. To stay backward compatible that is still the
 * default, but it now logs a warning on startup.
 *
 * Opt in to verification with `POSTGRES_SSL_REJECT_UNAUTHORIZED=true`.
 * Set it to `false` to keep the old behaviour knowingly (no warning, just an
 * info line).
 */

export const POSTGRES_SSL_REJECT_UNAUTHORIZED_ENV =
  "POSTGRES_SSL_REJECT_UNAUTHORIZED";

export type PostgresSslVerification = {
  /** Value to pass as `ssl.rejectUnauthorized`. */
  rejectUnauthorized: boolean;
  /** Log line to print on startup (none when verification is enabled). */
  message?: { level: "warn" | "info"; text: string };
};

/**
 * Resolves whether the Postgres server certificate must be verified.
 * Pure function so it can be tested without touching the real connection.
 */
export const resolvePostgresSslVerification = (
  env: Record<string, string | undefined> = process.env
): PostgresSslVerification => {
  const raw = env[POSTGRES_SSL_REJECT_UNAUTHORIZED_ENV]?.trim().toLowerCase();

  if (raw === "true" || raw === "1") {
    return { rejectUnauthorized: true };
  }

  if (raw === "false" || raw === "0") {
    return {
      rejectUnauthorized: false,
      message: {
        level: "info",
        text: `POSTGRES SSL certificate verification is disabled (${POSTGRES_SSL_REJECT_UNAUTHORIZED_ENV}=false).`,
      },
    };
  }

  return {
    rejectUnauthorized: false,
    message: {
      level: "warn",
      text:
        `⚠️  POSTGRES SSL certificate verification is DISABLED (default for backward compatibility). ` +
        `The database connection is open to man-in-the-middle attacks. ` +
        `Set ${POSTGRES_SSL_REJECT_UNAUTHORIZED_ENV}=true to verify the server certificate ` +
        `(or =false to keep the current behaviour and silence this warning). ` +
        `The insecure default may change in a future major version.`,
    },
  };
};

/** Resolves the setting and prints its startup log line, if any. */
export const getPostgresRejectUnauthorized = (
  env: Record<string, string | undefined> = process.env
): boolean => {
  const { rejectUnauthorized, message } = resolvePostgresSslVerification(env);
  if (message?.level === "warn") {
    console.warn(message.text);
  } else if (message) {
    console.log(message.text);
  }
  return rejectUnauthorized;
};
