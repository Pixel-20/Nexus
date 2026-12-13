import { describe, expect, it } from "vitest";
import { parseAllowedTelegramIds, parseAllowedWaIds, parseEnv } from "./env";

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

describe("CHANNEL", () => {
  const {
    ALLOWED_WA_IDS: _a,
    WHATSAPP_TOKEN: _t,
    WHATSAPP_PHONE_NUMBER_ID: _p,
    WHATSAPP_APP_SECRET: _s,
    WHATSAPP_VERIFY_TOKEN: _v,
    ...shared
  } = valid;
  const telegram = {
    ...shared,
    CHANNEL: "telegram",
    TELEGRAM_BOT_TOKEN: "123456:ABC-def",
    TELEGRAM_WEBHOOK_SECRET: "s3cret_value-1",
    ALLOWED_TELEGRAM_IDS: "111222333, 444555666",
  };

  it("defaults to whatsapp, which needs the WhatsApp vars but not the Telegram ones", () => {
    expect(parseEnv(valid).CHANNEL).toBe("whatsapp");
    expect(parseEnv(valid).TELEGRAM_BOT_TOKEN).toBeUndefined();
    expect(() => parseEnv(shared)).toThrow(
      /Missing: ALLOWED_WA_IDS, WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_APP_SECRET, WHATSAPP_VERIFY_TOKEN/,
    );
  });

  it("telegram needs the Telegram vars but not the WhatsApp ones", () => {
    const env = parseEnv(telegram);
    expect(env.CHANNEL).toBe("telegram");
    expect(env.ALLOWED_TELEGRAM_IDS).toEqual(["111222333", "444555666"]);
    expect(env.WHATSAPP_TOKEN).toBeUndefined();
    expect(() => parseEnv({ ...shared, CHANNEL: "telegram" })).toThrow(
      /Missing: TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET, ALLOWED_TELEGRAM_IDS/,
    );
  });

  it("rejects an unknown channel", () => {
    expect(() => parseEnv({ ...valid, CHANNEL: "sms" })).toThrow(/CHANNEL/);
  });

  it("TELEGRAM_WEBHOOK_SECRET must be 1-256 chars of A-Z a-z 0-9 _ -, and errors never echo it", () => {
    expect(parseEnv({ ...telegram, TELEGRAM_WEBHOOK_SECRET: "a".repeat(256) }).TELEGRAM_WEBHOOK_SECRET).toHaveLength(256);
    for (const bad of ["has space", "semi;colon", "a".repeat(257), "é"]) {
      let message = "";
      try {
        parseEnv({ ...telegram, TELEGRAM_WEBHOOK_SECRET: bad });
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toMatch(/TELEGRAM_WEBHOOK_SECRET: must be 1-256 characters/);
      expect(message).not.toContain(bad);
    }
  });

  it("ALLOWED_TELEGRAM_IDS must be numeric user ids", () => {
    expect(parseAllowedTelegramIds(" 123, 456 ,123")).toEqual(["123", "456"]);
    expect(() => parseAllowedTelegramIds("@someone")).toThrow(/numeric/);
    expect(() => parseAllowedTelegramIds("+123")).toThrow(/numeric/);
    expect(() => parseAllowedTelegramIds(" , ")).toThrow(/at least one/);
    expect(() => parseEnv({ ...telegram, ALLOWED_TELEGRAM_IDS: "-100123" })).toThrow(/ALLOWED_TELEGRAM_IDS/);
  });
});
