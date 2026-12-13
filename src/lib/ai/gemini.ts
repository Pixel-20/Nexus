import { ApiError, type Content, FinishReason, GoogleGenAI, type MediaResolution, type Part } from "@google/genai";
import { RetryAfterError } from "inngest";
import { z } from "zod";
import { env } from "@/lib/env";
import { jitterMs, withAiSlot } from "./rate-limit";

/** One shared client, created on first use (env is validated lazily). */
let client: GoogleGenAI | undefined;

export function getGenAI(): GoogleGenAI {
  client ??= new GoogleGenAI({ apiKey: env.GEMINI_API_KEY });
  return client;
}

export const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * JSON Schema keywords Gemini's `responseJsonSchema` documents as supported
 * (see GenerateContentConfig.responseJsonSchema in @google/genai). Everything
 * else (`$schema`, `pattern`, `maxLength`, …) is dropped before sending; Zod
 * still enforces it on the way back.
 */
const SUPPORTED_KEYWORDS = new Set([
  "$id",
  "$defs",
  "$ref",
  "$anchor",
  "type",
  "format",
  "title",
  "description",
  "enum",
  "items",
  "prefixItems",
  "minItems",
  "maxItems",
  "minimum",
  "maximum",
  "anyOf",
  "oneOf",
  "properties",
  "additionalProperties",
  "required",
  "propertyOrdering",
]);

/** Keywords whose value is a map of name -> subschema (the names are not keywords). */
const SCHEMA_MAPS = new Set(["properties", "$defs"]);
/** Keywords whose value is a subschema or a list of subschemas. */
const SUBSCHEMAS = new Set(["items", "prefixItems", "anyOf", "oneOf", "additionalProperties"]);

function sanitizeSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(sanitizeSchema);
  if (node === null || typeof node !== "object") return node;

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (!SUPPORTED_KEYWORDS.has(key)) continue;
    if (SCHEMA_MAPS.has(key) && value && typeof value === "object") {
      out[key] = Object.fromEntries(Object.entries(value).map(([name, sub]) => [name, sanitizeSchema(sub)]));
    } else if (SUBSCHEMAS.has(key)) {
      out[key] = sanitizeSchema(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/**
 * JSON Schema for Gemini derived from a Zod schema. Uses the *input* side so
 * schemas may clamp values with `.transform()` after validation.
 */
export function toGeminiJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return sanitizeSchema(z.toJSONSchema(schema, { io: "input" })) as Record<string, unknown>;
}

/** The model answered, but not with JSON matching the schema (after one retry). */
export class GeminiOutputError extends Error {
  constructor(label: string, issues: string) {
    super(`Gemini output for "${label}" failed validation after retry: ${issues}`);
    this.name = "GeminiOutputError";
  }
}

type ParseResult<T> = { ok: true; data: T } | { ok: false; error: string; paths: string };

/** Parses model text as JSON and validates it. Never throws. */
export function parseModelJson<S extends z.ZodType>(schema: S, text: string): ParseResult<z.output<S>> {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, error: "The response was not valid JSON.", paths: "(not JSON)" };
  }
  const result = schema.safeParse(json);
  if (result.success) return { ok: true, data: result.data };
  return {
    ok: false,
    error: z.prettifyError(result.error),
    // Paths and codes only: safe to put in logs and error messages (no content).
    paths: result.error.issues.map((i) => `${i.path.join(".") || "(root)"}:${i.code}`).join(", "),
  };
}

// ---------- API errors → retry later ----------

/** 429 without a usable retryDelay. */
export const RATE_LIMITED_RETRY_MS = 30_000;
/** 503: the model is overloaded. */
export const UNAVAILABLE_RETRY_MS = 10_000;

/**
 * The retryDelay of a 429, in ms, or null. The SDK's ApiError.message is the
 * response body as JSON (JSON.stringify in throwErrorIfNotOK); Google API
 * errors are google.rpc.Status: { error: { code, message, status, details } },
 * where a details entry of @type "type.googleapis.com/google.rpc.RetryInfo"
 * carries retryDelay as a proto Duration string ("37s", "1.5s"). Anything
 * else (not JSON, no RetryInfo, odd format) → null.
 */
export function geminiRetryDelayMs(message: string): number | null {
  let body: unknown;
  try {
    body = JSON.parse(message);
  } catch {
    return null;
  }
  if (Array.isArray(body)) body = body[0];
  const details = (body as { error?: { details?: unknown } } | null)?.error?.details;
  if (!Array.isArray(details)) return null;
  for (const d of details) {
    const entry = d as { "@type"?: unknown; retryDelay?: unknown } | null;
    if (typeof entry?.["@type"] !== "string" || !entry["@type"].endsWith("google.rpc.RetryInfo")) continue;
    const match = typeof entry.retryDelay === "string" ? /^(\d+(?:\.\d+)?)s$/.exec(entry.retryDelay) : null;
    if (match) return Math.ceil(Number(match[1]) * 1000);
  }
  return null;
}

/**
 * 429 → retry after Gemini's retryDelay (else 30s); 503 → after 10s. Always
 * plus a little jitter: never an instant retry. Other errors → null (thrown as they are).
 * The returned error carries no API message (it can quote the request).
 */
export function toRetryAfterError(err: unknown, label: string, random?: () => number): RetryAfterError | null {
  if (!(err instanceof ApiError)) return null;
  if (err.status === 429) {
    const delay = geminiRetryDelayMs(err.message) ?? RATE_LIMITED_RETRY_MS;
    return new RetryAfterError(`Gemini 429 (${label})`, delay + jitterMs(random));
  }
  if (err.status === 503) {
    return new RetryAfterError(`Gemini 503 (${label})`, UNAVAILABLE_RETRY_MS + jitterMs(random));
  }
  return null;
}

export type GenerateJsonOptions = {
  /** Short name for logs, e.g. "intent". */
  label?: string;
  mediaResolution?: MediaResolution;
  timeoutMs?: number;
  temperature?: number;
};

/**
 * Calls Gemini with JSON output constrained by `schema`, then validates with
 * Zod. On a validation failure it retries once, showing the model its previous
 * answer and the validation error; a second failure throws GeminiOutputError.
 * Every call (the retry included) first takes a slot from the shared limiter
 * (rate-limit.ts): a full minute or a 429/503 throws RetryAfterError (Inngest
 * retries the step later), a used-up day throws AiQuotaExhaustedError.
 */
export async function generateJson<S extends z.ZodType>(
  model: string,
  systemPrompt: string,
  parts: Part[],
  schema: S,
  options: GenerateJsonOptions = {},
): Promise<z.output<S>> {
  const label = options.label ?? "generateJson";
  const responseJsonSchema = toGeminiJsonSchema(schema);
  const contents: Content[] = [{ role: "user", parts }];

  for (let attempt = 1; ; attempt++) {
    const text = await withAiSlot(model, () =>
      callModel({ model, systemPrompt, contents, responseJsonSchema, options, label, attempt }),
    );
    const parsed = parseModelJson(schema, text);
    if (parsed.ok) return parsed.data;

    console.warn("[gemini] output failed validation", { label, model, attempt, issues: parsed.paths });
    if (attempt >= 2) throw new GeminiOutputError(label, parsed.paths);

    contents.push(
      { role: "model", parts: [{ text }] },
      {
        role: "user",
        parts: [
          {
            text: `Your previous response did not match the required JSON schema:\n${parsed.error}\nReturn only the corrected JSON.`,
          },
        ],
      },
    );
  }
}

async function callModel(args: {
  model: string;
  systemPrompt: string;
  contents: Content[];
  responseJsonSchema: Record<string, unknown>;
  options: GenerateJsonOptions;
  label: string;
  attempt: number;
}): Promise<string> {
  const { model, systemPrompt, contents, responseJsonSchema, options, label, attempt } = args;
  const started = performance.now();
  try {
    const res = await getGenAI().models.generateContent({
      model,
      contents,
      config: {
        systemInstruction: systemPrompt,
        responseMimeType: "application/json",
        responseJsonSchema,
        temperature: options.temperature,
        mediaResolution: options.mediaResolution,
        abortSignal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      },
    });
    const usage = res.usageMetadata;
    console.info("[gemini] ok", {
      label,
      model,
      attempt,
      latencyMs: Math.round(performance.now() - started),
      finishReason: res.candidates?.[0]?.finishReason,
      promptTokens: usage?.promptTokenCount,
      outputTokens: usage?.candidatesTokenCount,
      thoughtsTokens: usage?.thoughtsTokenCount,
      totalTokens: usage?.totalTokenCount,
    });
    if (res.candidates?.[0]?.finishReason === FinishReason.MAX_TOKENS) {
      // No maxOutputTokens is set, so this is the model's own cap: the JSON is cut off.
      console.warn("[gemini] output hit MAX_TOKENS; JSON is likely truncated", {
        label,
        model,
        attempt,
        outputTokens: usage?.candidatesTokenCount,
        thoughtsTokens: usage?.thoughtsTokenCount,
      });
    }
    return res.text ?? "";
  } catch (err) {
    const retry = toRetryAfterError(err, label);
    console.warn("[gemini] call failed", {
      label,
      model,
      attempt,
      latencyMs: Math.round(performance.now() - started),
      status: (err as { status?: unknown })?.status,
      error: (err as Error)?.name,
      retryAfterSeconds: retry?.retryAfter,
    });
    throw retry ?? err;
  }
}
