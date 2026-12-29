import { describe, test, expect } from "bun:test";
import {
  resolvePostgresSslVerification,
  POSTGRES_SSL_REJECT_UNAUTHORIZED_ENV as KEY,
} from "./db-ssl";

describe("resolvePostgresSslVerification", () => {
  test("unset → legacy default (no verification) with a warning", () => {
    const r = resolvePostgresSslVerification({});
    expect(r.rejectUnauthorized).toBe(false);
    expect(r.message?.level).toBe("warn");
    expect(r.message?.text).toContain(KEY);
  });

  test("empty or unknown value → legacy default with a warning", () => {
    for (const v of ["", "  ", "yes", "maybe"]) {
      const r = resolvePostgresSslVerification({ [KEY]: v });
      expect(r.rejectUnauthorized).toBe(false);
      expect(r.message?.level).toBe("warn");
    }
  });

  test("true → verification enabled, no log line", () => {
    for (const v of ["true", "TRUE", " True ", "1"]) {
      const r = resolvePostgresSslVerification({ [KEY]: v });
      expect(r.rejectUnauthorized).toBe(true);
      expect(r.message).toBeUndefined();
    }
  });

  test("explicit false → verification disabled, info instead of warning", () => {
    for (const v of ["false", "FALSE", "0"]) {
      const r = resolvePostgresSslVerification({ [KEY]: v });
      expect(r.rejectUnauthorized).toBe(false);
      expect(r.message?.level).toBe("info");
    }
  });
});
