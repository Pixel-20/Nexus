import { z } from "zod";

/**
 * Server environment. The ONLY place that reads process.env.
 *
 * Validation is lazy: nothing is checked until a value is first read, so
 * `next build` does not fail when runtime-only secrets are absent at build time.
 * Error messages name variables only, never their values.
 */

const DIGITS_ONLY = /^\d+$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** "9198xxxx, +1415xxxx" -> ["9198xxxx", "1415xxxx"]. Each entry must be digits (one leading "+" allowed). */
export function parseAllowedWaIds(raw: string): string[] {
  const ids = raw
    .split(",")
    .map((s) => s.trim().replace(/^\+/, ""))
    .filter((s) => s.length > 0);
  if (ids.length === 0) throw new Error("must contain at least one WhatsApp ID");
  if (!ids.every((id) => DIGITS_ONLY.test(id))) {
    throw new Error("every entry must be digits only (country code + number, no spaces or symbols)");
  }
  return [...new Set(ids)];
}

const allowedWaIds = z.string().transform((raw, ctx) => {
  try {
    return parseAllowedWaIds(raw);
  } catch (e) {
    ctx.addIssue({ code: "custom", message: (e as Error).message });
    return z.NEVER;
  }
});

const encryptionKey = z.string().refine(
  (s) => BASE64.test(s) && s.length % 4 === 0 && Buffer.from(s, "base64").length === 32,
  { message: "must be base64 that decodes to exactly 32 bytes" },
);

const booleanString = z.enum(["true", "false"]).transform((v) => v === "true");

const required = z.string().min(1);

const baseSchema = z.object({
  APP_URL: z.url(),
  ALLOWED_WA_IDS: allowedWaIds,
  DEFAULT_TIMEZONE: required.default("Asia/Kolkata"),

  DATABASE_URL: required,

  WHATSAPP_TOKEN: required,
  WHATSAPP_PHONE_NUMBER_ID: required,
  WHATSAPP_APP_SECRET: required,
  WHATSAPP_VERIFY_TOKEN: required,
  GRAPH_API_VERSION: required.default("v23.0"),

  GEMINI_API_KEY: required,
  MODEL_FAST: required,
  /** Optional: defaults to MODEL_FAST (only flash-lite is used for text, for free-tier limits). */
  MODEL_SMART: required.optional(),
  EMBEDDING_MODEL: required,
  EMBEDDING_DIM: z.coerce.number().int().positive().default(768),
  /** Shared Gemini limiter (src/lib/ai/rate-limit.ts): headroom under the free tier's 15 RPM / 500 RPD. */
  GEMINI_RPM: z.coerce.number().int().positive().default(12),
  GEMINI_RPD: z.coerce.number().int().positive().default(450),

  GOOGLE_CLIENT_ID: required,
  GOOGLE_CLIENT_SECRET: required,
  GOOGLE_OAUTH_TESTING: booleanString,
  TOKEN_ENCRYPTION_KEY: encryptionKey,

  INNGEST_EVENT_KEY: required.optional(),
  INNGEST_SIGNING_KEY: required.optional(),
});

export const envSchema = baseSchema.transform((e) => ({ ...e, MODEL_SMART: e.MODEL_SMART ?? e.MODEL_FAST }));

export type Env = z.output<typeof envSchema>;

type Source = Record<string, string | undefined>;

/** Pure parser (used directly by tests). Empty strings count as missing. */
export function parseEnv(source: Source): Env {
  const cleaned: Source = {};
  for (const key of Object.keys(baseSchema.shape)) {
    const value = source[key]?.trim();
    cleaned[key] = value ? value : undefined;
  }

  const result = envSchema.safeParse(cleaned);
  if (result.success) return result.data;

  const missing: string[] = [];
  const invalid: string[] = [];
  for (const issue of result.error.issues) {
    const key = String(issue.path[0]);
    if (cleaned[key] === undefined) missing.push(key);
    else invalid.push(`${key}: ${issue.message}`);
  }

  const lines = ["Invalid server environment."];
  if (missing.length) lines.push(`Missing: ${[...new Set(missing)].join(", ")}`);
  if (invalid.length) lines.push(`Invalid:\n  - ${invalid.join("\n  - ")}`);
  throw new Error(lines.join("\n"));
}

let cached: Env | undefined;

export function getEnv(): Env {
  cached ??= parseEnv(process.env);
  return cached;
}

/** Typed, lazily validated env. First property access validates everything. */
export const env: Env = new Proxy({} as Env, {
  get: (_target, prop) => getEnv()[prop as keyof Env],
  has: (_target, prop) => prop in getEnv(),
});
