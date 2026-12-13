import { describe, expect, it } from "vitest";
import { parseAllowedWaIds, parseEnv } from "./env";

const KEY_32 = Buffer.alloc(32, 7).toString("base64");

const valid = {
  APP_URL: "https://nexus.example.com",
  ALLOWED_WA_IDS: "919876543210",
  DATABASE_URL: "postgres://u:p@localhost/db",
  WHATSAPP_TOKEN: "t",
  WHATSAPP_PHONE_NUMBER_ID: "123",
  WHATSAPP_APP_SECRET: "s",
  WHATSAPP_VERIFY_TOKEN: "v",
  GEMINI_API_KEY: "g",
  MODEL_FAST: "fast-model",
  MODEL_SMART: "smart-model",
  EMBEDDING_MODEL: "embed-model",
  GOOGLE_CLIENT_ID: "cid",
  GOOGLE_CLIENT_SECRET: "csecret",
  GOOGLE_OAUTH_TESTING: "true",
  TOKEN_ENCRYPTION_KEY: KEY_32,
};

describe("parseAllowedWaIds", () => {
  it("splits, trims, strips a leading +, and dedupes", () => {
    expect(parseAllowedWaIds(" 919876543210, +14155550123 ,,919876543210")).toEqual([
      "919876543210",
      "14155550123",
    ]);
  });

  it("rejects non-digit entries", () => {
    expect(() => parseAllowedWaIds("91987abc")).toThrow(/digits only/);
    expect(() => parseAllowedWaIds("91 98765")).toThrow(/digits only/);
    expect(() => parseAllowedWaIds("91-98765")).toThrow(/digits only/);
  });

  it("rejects an empty list", () => {
    expect(() => parseAllowedWaIds(" , ")).toThrow(/at least one/);
  });
});

describe("parseEnv", () => {
  it("parses ALLOWED_WA_IDS into string[] and applies defaults", () => {
    const env = parseEnv({ ...valid, ALLOWED_WA_IDS: "919876543210,14155550123" });
    expect(env.ALLOWED_WA_IDS).toEqual(["919876543210", "14155550123"]);
    expect(env.DEFAULT_TIMEZONE).toBe("Asia/Kolkata");
    expect(env.GRAPH_API_VERSION).toBe("v23.0");
    expect(env.EMBEDDING_DIM).toBe(768);
    expect(env.GOOGLE_OAUTH_TESTING).toBe(true);
  });

  it("MODEL_SMART is optional and defaults to MODEL_FAST", () => {
    expect(parseEnv({ ...valid, MODEL_SMART: undefined }).MODEL_SMART).toBe("fast-model");
    expect(parseEnv({ ...valid, MODEL_SMART: "" }).MODEL_SMART).toBe("fast-model");
    expect(parseEnv(valid).MODEL_SMART).toBe("smart-model");
  });

  it("GEMINI_RPM / GEMINI_RPD default to 12 / 450 and must be positive integers", () => {
    const env = parseEnv(valid);
    expect(env.GEMINI_RPM).toBe(12);
    expect(env.GEMINI_RPD).toBe(450);
    expect(parseEnv({ ...valid, GEMINI_RPM: "5", GEMINI_RPD: "100" })).toMatchObject({ GEMINI_RPM: 5, GEMINI_RPD: 100 });
    expect(() => parseEnv({ ...valid, GEMINI_RPM: "0" })).toThrow(/GEMINI_RPM/);
    expect(() => parseEnv({ ...valid, GEMINI_RPD: "lots" })).toThrow(/GEMINI_RPD/);
  });

  it("reports an invalid ALLOWED_WA_IDS without echoing its value", () => {
    expect(() => parseEnv({ ...valid, ALLOWED_WA_IDS: "secret-ish-value" })).toThrow(
      /ALLOWED_WA_IDS: every entry must be digits only/,
    );
    try {
      parseEnv({ ...valid, ALLOWED_WA_IDS: "secret-ish-value" });
    } catch (e) {
      expect((e as Error).message).not.toContain("secret-ish-value");
    }
  });

  it("lists every missing var, treating empty strings as missing", () => {
    const { DATABASE_URL: _d, GEMINI_API_KEY: _g, ...rest } = valid;
    expect(() => parseEnv({ ...rest, WHATSAPP_TOKEN: "" })).toThrow(
      /Missing: DATABASE_URL, WHATSAPP_TOKEN, GEMINI_API_KEY/,
    );
  });

  it("requires TOKEN_ENCRYPTION_KEY to decode to 32 bytes", () => {
    const short = Buffer.alloc(16).toString("base64");
    expect(() => parseEnv({ ...valid, TOKEN_ENCRYPTION_KEY: short })).toThrow(/TOKEN_ENCRYPTION_KEY/);
  });
});
