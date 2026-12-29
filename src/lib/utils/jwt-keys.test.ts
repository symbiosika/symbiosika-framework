import { describe, test, expect } from "bun:test";
import jwt from "jsonwebtoken";
import { generateJWTSecret, generateJWTKeys } from "./jwt-keys";

describe("generateJWTSecret", () => {
  test("returns a random 64-byte base64 secret", () => {
    const a = generateJWTSecret();
    const b = generateJWTSecret();
    expect(Buffer.from(a, "base64").length).toBe(64);
    expect(a).not.toBe(b);
  });

  test("works as HS256 secret for sign and verify", () => {
    const secret = generateJWTSecret();
    const token = jwt.sign({ sub: "u1" }, secret, { expiresIn: 60 });
    expect(jwt.decode(token, { complete: true })?.header.alg).toBe("HS256");
    const decoded = jwt.verify(token, secret, { algorithms: ["HS256"] });
    expect((decoded as jwt.JwtPayload).sub).toBe("u1");
  });
});

describe("generateJWTKeys (deprecated)", () => {
  test("returns the same secret for private and public key", async () => {
    const { privateKey, publicKey } = await generateJWTKeys();
    expect(privateKey).toBe(publicKey);
    // Signing with the "private" and verifying with the "public" value must
    // work, exactly like the auth middleware does.
    const token = jwt.sign({ sub: "u1" }, privateKey);
    expect(() => jwt.verify(token, publicKey)).not.toThrow();
  });
});
