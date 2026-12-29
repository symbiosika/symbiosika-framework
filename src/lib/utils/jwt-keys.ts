import { randomBytes } from "node:crypto";

/**
 * Generates the secret for signing/verifying session JWTs.
 *
 * Session and access tokens are HS256 (HMAC-SHA256): `jsonwebtoken` signs with
 * `JWT_PRIVATE_KEY` and verifies with `JWT_PUBLIC_KEY`, so both variables must
 * hold the SAME secret. A random 64-byte secret is all HS256 needs; an RSA key
 * pair (as generated here previously) was never used as RSA and only made the
 * two variables differ, which breaks verification.
 */
export function generateJWTSecret(): string {
  return randomBytes(64).toString("base64");
}

/**
 * @deprecated Use `generateJWTSecret()`. Kept for backward compatibility:
 * returns the same HS256 secret for both values.
 */
export async function generateJWTKeys(): Promise<{
  privateKey: string;
  publicKey: string;
}> {
  const secret = generateJWTSecret();
  return { privateKey: secret, publicKey: secret };
}

/**
 * Checks if JWT keys exist and generates them if missing.
 *
 * The generated key material is written to a local file with owner-only
 * permissions (0600) instead of being printed to stdout — printing private key
 * material would leak it into terminal scrollback, CI logs, and aggregated log
 * pipelines.
 */
export async function ensureJWTKeys(): Promise<void> {
  const privateKey = process.env.JWT_PRIVATE_KEY;
  const publicKey = process.env.JWT_PUBLIC_KEY;

  if (!privateKey || !publicKey) {
    console.log("\n🔑 JWT Keys are missing from environment variables!");
    console.log("Generating new HS256 secret...\n");

    const secret = generateJWTSecret();

    const { writeFile } = await import("node:fs/promises");
    const outPath = "./jwt-keys.generated.env";
    await writeFile(
      outPath,
      `JWT_PRIVATE_KEY=${secret}\nJWT_PUBLIC_KEY=${secret}\n`,
      { mode: 0o600 }
    );

    console.log(
      `📋 New JWT keys written to ${outPath} (permissions 0600). Move them into your .env file and delete the generated file.`
    );
    console.log(
      "⚠️  Keep these keys secret and never commit them to version control!\n"
    );

    process.exit(0);
  }
}
