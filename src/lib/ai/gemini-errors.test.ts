import { ApiError } from "@google/genai";
import { RetryAfterError } from "inngest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const { generateContent, acquire } = vi.hoisted(() => ({ generateContent: vi.fn(), acquire: vi.fn() }));

vi.mock("@google/genai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@google/genai")>()),
  GoogleGenAI: class {
    models = { generateContent };
  },
}));
vi.mock("@/lib/env", () => ({ env: { GEMINI_API_KEY: "k" } }));
vi.mock("./rate-limit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./rate-limit")>();
  return {
    ...actual,
    // The real wait/throw loop, with a stub in place of the DB slot.
    withAiSlot: async <T>(model: string, call: () => Promise<T>) => {
      await acquire(model);
      return call();
    },
  };
});

const { generateJson, geminiRetryDelayMs, RATE_LIMITED_RETRY_MS, toRetryAfterError, UNAVAILABLE_RETRY_MS } =
  await import("./gemini");
const { AiQuotaExhaustedError } = await import("./rate-limit");

/**
 * A 429 as the SDK throws it: ApiError whose message is JSON.stringify of the
 * response body (throwErrorIfNotOK), a google.rpc.Status with RetryInfo.
 */
function quota429(retryDelay?: string): ApiError {
  const details: unknown[] = [
    {
      "@type": "type.googleapis.com/google.rpc.QuotaFailure",
      violations: [{ quotaMetric: "generativelanguage.googleapis.com/generate_content_free_tier_requests" }],
    },
    { "@type": "type.googleapis.com/google.rpc.Help", links: [{ url: "https://ai.google.dev/gemini-api/docs/rate-limits" }] },
  ];
  if (retryDelay) details.push({ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay });
  const body = { error: { code: 429, message: "You exceeded your current quota.", status: "RESOURCE_EXHAUSTED", details } };
  return new ApiError({ message: JSON.stringify(body), status: 429 });
}

const noJitter = () => 0;

beforeEach(() => {
  generateContent.mockReset();
  acquire.mockReset();
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("geminiRetryDelayMs", () => {
  it("reads RetryInfo.retryDelay from the error body", () => {
    expect(geminiRetryDelayMs(quota429("37s").message)).toBe(37_000);
    expect(geminiRetryDelayMs(quota429("1.5s").message)).toBe(1_500);
  });

  it("is null without a usable RetryInfo", () => {
    expect(geminiRetryDelayMs(quota429().message)).toBeNull();
    expect(geminiRetryDelayMs("Too Many Requests")).toBeNull();
    expect(geminiRetryDelayMs(JSON.stringify({ error: { details: [{ "@type": "x.RetryInfo", retryDelay: 5 }] } }))).toBeNull();
    expect(
      geminiRetryDelayMs(JSON.stringify({ error: { details: [{ "@type": "google.rpc.RetryInfo", retryDelay: "soon" }] } })),
    ).toBeNull();
  });

  it("accepts the body wrapped in an array", () => {
    const body = JSON.parse(quota429("12s").message);
    expect(geminiRetryDelayMs(JSON.stringify([body]))).toBe(12_000);
  });
});

describe("toRetryAfterError", () => {
  it("429 → Gemini's retryDelay + jitter", () => {
    const err = toRetryAfterError(quota429("37s"), "intent", noJitter);
    expect(err).toBeInstanceOf(RetryAfterError);
    expect(err?.retryAfter).toBe("38");
  });

  it("429 without retryDelay → 30s + jitter", () => {
    expect(toRetryAfterError(quota429(), "intent", noJitter)?.retryAfter).toBe(String(RATE_LIMITED_RETRY_MS / 1000 + 1));
  });

  it("503 → 10s + jitter", () => {
    const err = toRetryAfterError(new ApiError({ message: '{"error":{"code":503}}', status: 503 }), "intent", noJitter);
    expect(err?.retryAfter).toBe(String(UNAVAILABLE_RETRY_MS / 1000 + 1));
  });

  it("never retries instantly, even on a 0s retryDelay", () => {
    expect(Number(toRetryAfterError(quota429("0s"), "intent", noJitter)?.retryAfter)).toBeGreaterThanOrEqual(1);
  });

  it("leaves other errors alone and keeps the API message out", () => {
    expect(toRetryAfterError(new ApiError({ message: "bad", status: 400 }), "x")).toBeNull();
    expect(toRetryAfterError(new ApiError({ message: "boom", status: 500 }), "x")).toBeNull();
    expect(toRetryAfterError(new Error("network"), "x")).toBeNull();
    expect(toRetryAfterError(quota429("37s"), "intent")?.message).toBe("Gemini 429 (intent)");
  });
});

describe("generateJson and the limiter", () => {
  const schema = z.object({ ok: z.boolean() });
  const reply = { text: '{"ok":true}', candidates: [{ finishReason: "STOP" }] };

  it("takes a slot before every model call, the validation retry included", async () => {
    generateContent.mockResolvedValueOnce({ ...reply, text: "nope" }).mockResolvedValueOnce(reply);
    await expect(generateJson("model-a", "sys", [{ text: "hi" }], schema)).resolves.toEqual({ ok: true });
    expect(acquire).toHaveBeenCalledTimes(2);
    expect(acquire).toHaveBeenCalledWith("model-a");
  });

  it("a Gemini 429 becomes RetryAfterError (the step retries later, not now)", async () => {
    generateContent.mockRejectedValueOnce(quota429("20s"));
    const err = await generateJson("m", "sys", [{ text: "hi" }], schema).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RetryAfterError);
    expect(Number((err as RetryAfterError).retryAfter)).toBeGreaterThanOrEqual(21);
    expect(generateContent).toHaveBeenCalledTimes(1);
  });

  it("a 503 becomes RetryAfterError(~10s)", async () => {
    generateContent.mockRejectedValueOnce(new ApiError({ message: "{}", status: 503 }));
    const err = await generateJson("m", "sys", [{ text: "hi" }], schema).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RetryAfterError);
    expect(Number((err as RetryAfterError).retryAfter)).toBeGreaterThanOrEqual(11);
  });

  it("the daily limit: no model call at all", async () => {
    acquire.mockRejectedValueOnce(new AiQuotaExhaustedError("m"));
    await expect(generateJson("m", "sys", [{ text: "hi" }], schema)).rejects.toBeInstanceOf(AiQuotaExhaustedError);
    expect(generateContent).not.toHaveBeenCalled();
  });
});
