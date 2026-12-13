import { AsyncLocalStorage } from "node:async_hooks";
import { sql } from "drizzle-orm";
import { RetryAfterError } from "inngest";
import { getDb } from "@/lib/db/client";
import { env } from "@/lib/env";

/**
 * Shared Gemini rate limiter. Every model call takes a slot first (generateJson,
 * and later embeddings under their own model key). Counts live in
 * ai_rate_windows, one row per model per minute, so all Vercel instances,
 * Inngest steps and local scripts share one budget.
 *
 * - Minute full → RetryAfterError until the next minute (+ jitter): Inngest
 *   retries the step then. In scripts (waitOnRateLimits()), we sleep and retry.
 * - Day used up → AiQuotaExhaustedError, no call. process-message saves the
 *   message raw instead.
 *
 * The day is counted in Pacific time: Google resets requests-per-day quotas
 * at midnight Pacific (ai.google.dev rate-limits docs), so counting any other
 * day would let two of our "days" overlap one of Google's.
 */

export const QUOTA_TIMEZONE = "America/Los_Angeles";

/** Rows older than this before the quota day starts are pruned on the way. */
const PRUNE_AFTER_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60_000;
/** "A few seconds" of jitter on top of every wait, so queued steps don't all fire on :00. */
const JITTER_MIN_MS = 1_000;
const JITTER_MAX_MS = 4_000;
/** Scripts only: how many waits one call may sit through before giving up. */
const MAX_SCRIPT_WAITS = 10;

export type RateLimits = { rpm: number; rpd: number };

export function defaultLimits(): RateLimits {
  return { rpm: env.GEMINI_RPM, rpd: env.GEMINI_RPD };
}

/** The daily budget is used up: don't call the model until the quota day ends. */
export class AiQuotaExhaustedError extends Error {
  constructor(readonly model: string) {
    super(`AI daily limit reached for ${model}`);
    this.name = "AiQuotaExhaustedError";
  }
}

// ---------- pure time helpers ----------

/** Start of the minute window `now` falls in. */
export function minuteWindow(now: Date): Date {
  return new Date(Math.floor(now.getTime() / MINUTE_MS) * MINUTE_MS);
}

/** Milliseconds until the next minute window starts (1…60,000). */
export function msUntilNextMinute(now: Date): number {
  return minuteWindow(now).getTime() + MINUTE_MS - now.getTime();
}

/** Offset of `timeZone` from UTC at instant `t`, in ms (e.g. -8h for PST). */
function zoneOffsetMs(t: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(t));
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"), n("second"));
  return asUtc - Math.floor(t / 1000) * 1000;
}

/** The instant the quota day containing `now` started (local midnight in `timeZone`). */
export function quotaDayStart(now: Date, timeZone: string = QUOTA_TIMEZONE): Date {
  const local = new Date(now.getTime() + zoneOffsetMs(now.getTime(), timeZone));
  const midnightAsUtc = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  // The offset at midnight can differ from now's (DST change during the day).
  let start = midnightAsUtc - zoneOffsetMs(midnightAsUtc, timeZone);
  start = midnightAsUtc - zoneOffsetMs(start, timeZone);
  return new Date(start);
}

export function jitterMs(random: () => number = Math.random): number {
  return Math.round(JITTER_MIN_MS + random() * (JITTER_MAX_MS - JITTER_MIN_MS));
}

// ---------- the slot ----------

/**
 * What the store saw: the day's calls so far (before this one) and the
 * minute's count after taking a slot, or null if no slot was taken.
 */
export type SlotCounts = { dayUsed: number; minuteCount: number | null };

export type SlotDecision = { type: "granted"; minuteCount: number } | { type: "minute_full" } | { type: "day_exhausted" };

export function decideSlot(counts: SlotCounts, limits: RateLimits): SlotDecision {
  if (counts.minuteCount !== null) return { type: "granted", minuteCount: counts.minuteCount };
  return counts.dayUsed >= limits.rpd ? { type: "day_exhausted" } : { type: "minute_full" };
}

export type TakeSlotArgs = { model: string; windowStart: Date; dayStart: Date; limits: RateLimits };

/**
 * Takes a slot only if the day and the minute both have room. The minute's
 * count is incremented by one atomic INSERT … ON CONFLICT DO UPDATE … RETURNING;
 * its WHERE makes a full minute return no row instead of counting a call that
 * never happens. The day is a sum over the day's minute rows, read in the same
 * statement (concurrent callers can overshoot it by at most their number).
 */
export function takeSlotSql({ model, windowStart, dayStart, limits }: TakeSlotArgs) {
  const pruneBefore = new Date(dayStart.getTime() - PRUNE_AFTER_MS).toISOString();
  return sql`
    WITH pruned AS (
      DELETE FROM ai_rate_windows WHERE model = ${model}::text AND window_start < ${pruneBefore}::timestamptz
    ), day AS (
      SELECT coalesce(sum(count), 0)::int AS used
      FROM ai_rate_windows
      WHERE model = ${model}::text AND window_start >= ${dayStart.toISOString()}::timestamptz
    ), slot AS (
      INSERT INTO ai_rate_windows (model, window_start, count)
      SELECT ${model}::text, ${windowStart.toISOString()}::timestamptz, 1 FROM day WHERE day.used < ${limits.rpd}::int
      ON CONFLICT (model, window_start) DO UPDATE SET count = ai_rate_windows.count + 1
      WHERE ai_rate_windows.count < ${limits.rpm}::int
      RETURNING count
    )
    SELECT (SELECT used FROM day) AS day_used, (SELECT count FROM slot) AS minute_count`;
}

export type RateWindowStore = { take(args: TakeSlotArgs): Promise<SlotCounts> };

export const dbRateWindowStore: RateWindowStore = {
  async take(args) {
    const result = await getDb().execute(takeSlotSql(args));
    const row = result.rows[0] as { day_used?: unknown; minute_count?: unknown } | undefined;
    return {
      dayUsed: Number(row?.day_used ?? 0),
      minuteCount: row?.minute_count === null || row?.minute_count === undefined ? null : Number(row.minute_count),
    };
  },
};

export type SlotOptions = {
  limits?: RateLimits;
  now?: Date;
  store?: RateWindowStore;
  random?: () => number;
};

/**
 * Takes one slot for `model` or throws: RetryAfterError (minute full) or
 * AiQuotaExhaustedError (day used up). Logs model and counts only.
 */
export async function acquireAiSlot(model: string, options: SlotOptions = {}): Promise<void> {
  const limits = options.limits ?? defaultLimits();
  const now = options.now ?? new Date();
  const store = options.store ?? dbRateWindowStore;
  const counts = await store.take({ model, windowStart: minuteWindow(now), dayStart: quotaDayStart(now), limits });
  const decision = decideSlot(counts, limits);

  if (decision.type === "granted") return;
  if (decision.type === "day_exhausted") {
    console.warn("[ai-limit] daily limit reached", { model, dayUsed: counts.dayUsed, rpd: limits.rpd });
    throw new AiQuotaExhaustedError(model);
  }
  const waitMs = msUntilNextMinute(now) + jitterMs(options.random);
  console.info("[ai-limit] minute full, retrying later", { model, rpm: limits.rpm, waitMs });
  throw new RetryAfterError(`AI rate limit (${model}): minute full`, waitMs);
}

// ---------- counting calls (logs only) ----------

const callCounter = new AsyncLocalStorage<{ calls: number }>();

/**
 * Runs `fn` and counts the model calls made inside it (every granted slot is
 * one call, a validation retry included). For logs: "how many calls did this
 * message cost". The result is plain JSON, so it can be a step result.
 */
export async function countAiCalls<T>(fn: () => Promise<T>): Promise<{ value: T; aiCalls: number }> {
  const counter = { calls: 0 };
  const value = await callCounter.run(counter, fn);
  return { value, aiCalls: counter.calls };
}

// ---------- scripts: wait instead of throwing ----------

let waitInProcess = false;

/** For scripts (no Inngest): rate-limit waits sleep and retry in-process instead of throwing. */
export function waitOnRateLimits(enabled = true): void {
  waitInProcess = enabled;
}

/** Milliseconds a RetryAfterError asks for (retryAfter is seconds, or an ISO date). */
export function retryAfterMs(err: RetryAfterError, now: Date = new Date()): number {
  const seconds = Number(err.retryAfter);
  if (Number.isFinite(seconds)) return seconds * 1000;
  const at = Date.parse(err.retryAfter);
  return Number.isFinite(at) ? Math.max(0, at - now.getTime()) : MINUTE_MS;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Takes a slot, then makes the call. Errors propagate; in scripts
 * (waitOnRateLimits), a RetryAfterError (from the limiter or a mapped
 * Gemini 429/503) is slept off and the whole thing retried, slot included.
 */
export async function withAiSlot<T>(
  model: string,
  call: () => Promise<T>,
  options: SlotOptions & { sleep?: (ms: number) => Promise<void> } = {},
): Promise<T> {
  for (let waits = 0; ; waits++) {
    try {
      await acquireAiSlot(model, options);
      const counter = callCounter.getStore();
      if (counter) counter.calls++;
      return await call();
    } catch (err) {
      if (!waitInProcess || !(err instanceof RetryAfterError) || waits >= MAX_SCRIPT_WAITS) throw err;
      const ms = retryAfterMs(err);
      console.info(`[ai-limit] waiting ${Math.ceil(ms / 1000)}s`);
      await (options.sleep ?? sleep)(ms);
    }
  }
}

// ---------- callers: the daily limit as a value ----------

export type QuotaGuarded<T> = { status: "ok"; value: T } | { status: "ai_quota" };

/** Runs `fn`; the daily limit becomes { status: "ai_quota" } (a plain step result) instead of an error. */
export async function guardQuota<T>(fn: () => Promise<T>): Promise<QuotaGuarded<T>> {
  try {
    return { status: "ok", value: await fn() };
  } catch (err) {
    if (err instanceof AiQuotaExhaustedError) return { status: "ai_quota" };
    throw err;
  }
}

/** Runs `fn`; the daily limit becomes null. */
export async function orNullOnQuota<T>(fn: () => Promise<T>): Promise<T | null> {
  const result = await guardQuota(fn);
  return result.status === "ok" ? result.value : null;
}
