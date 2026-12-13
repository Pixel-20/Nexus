import { describe, expect, it } from "vitest";
import { verifyTelegramSecret } from "./verify";

describe("verifyTelegramSecret", () => {
  const SECRET = "s3cret_value-1";
  it("accepts the right secret", () => expect(verifyTelegramSecret(SECRET, SECRET)).toBe(true));
  it("rejects a wrong secret (also a prefix or different case)", () => {
    expect(verifyTelegramSecret("wrong", SECRET)).toBe(false);
    expect(verifyTelegramSecret("s3cret_value", SECRET)).toBe(false);
    expect(verifyTelegramSecret("S3CRET_VALUE-1", SECRET)).toBe(false);
  });
  it("rejects a missing header, and fails closed without a configured secret", () => {
    expect(verifyTelegramSecret(null, SECRET)).toBe(false);
    expect(verifyTelegramSecret(undefined, SECRET)).toBe(false);
    expect(verifyTelegramSecret("", SECRET)).toBe(false);
    expect(verifyTelegramSecret(SECRET, undefined)).toBe(false);
  });
});
