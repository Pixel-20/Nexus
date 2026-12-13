import { RetryAfterError } from "inngest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderSql } from "@/test/fake-db";

const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("@/lib/db/client", () => ({ getDb: () => ({ execute }) }));
vi.mock("@/lib/env", () => ({ env: { GEMINI_RPM: 12, GEMINI_RPD: 450 } }));

const {
  acquireAiSlot,
  AiQuotaExhaustedError,
  countAiCalls,
  dbRateWindowStore,
  decideSlot,
  defaultLimits,
  guardQuota,
  minuteWindow,
  msUntilNextMinute,
  orNullOnQuota,
  quotaDayStart,
  retryAfterMs,
  takeSlotSql,
  waitOnRateLimits,
  withAiSlot,
} = await import("./rate-limit");
type RateWindowStore = import("./rate-limit").RateWindowStore;
type TakeSlotArgs = import("./rate-limit").TakeSlotArgs;

/**
 * In-memory twin of the SQL in takeSlotSql: the day is the sum of the model's
 * minute rows since dayStart; a slot is taken (count + 1) only if the day and
 * the minute both have room.
 */
function memoryStore() {
  const rows = new Map<string, number>(); // `${model}|${windowStartMs}` -> count
  const store: RateWindowStore = {
    async take({ model, windowStart, dayStart, limits }: TakeSlotArgs) {
      let dayUsed = 0;
      for (const [key, count] of rows) {
        const [m, start] = key.split("|");
        if (m === model && Number(start) >= dayStart.getTime()) dayUsed += count;
      }
      if (dayUsed >= limits.rpd) return { dayUsed, minuteCount: null };
      const key = `${model}|${windowStart.getTime()}`;
      const current = rows.get(key) ?? 0;
      if (current >= limits.rpm) return { dayUsed, minuteCount: null };
      rows.set(key, current + 1);
      return { dayUsed, minuteCount: current + 1 };
    },
  };
  return { store, rows };
}

const at = (iso: string) => new Date(iso);
const noJitter = () => 0;
const LIMITS = { rpm: 12, rpd: 450 };

async function errorOf(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  throw new Error("expected a rejection");
}

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  execute.mockReset();
});

afterEach(() => {
  waitOnRateLimits(false);
  vi.restoreAllMocks();
});

describe("minute windows", () => {
  it("floors to the minute and counts down to the next one", () => {
    expect(minuteWindow(at("2026-12-13T10:00:59.999Z")).toISOString()).toBe("2026-12-13T10:00:00.000Z");
    expect(minuteWindow(at("2026-12-13T10:01:00.000Z")).toISOString()).toBe("2026-12-13T10:01:00.000Z");
    expect(msUntilNextMinute(at("2026-12-13T10:00:15.000Z"))).toBe(45_000);
    expect(msUntilNextMinute(at("2026-12-13T10:00:59.500Z"))).toBe(500);
    expect(msUntilNextMinute(at("2026-12-13T10:01:00.000Z"))).toBe(60_000);
  });
});

describe("quotaDayStart (Pacific midnight, Google's RPD reset)", () => {
  it("in winter (PST, UTC-8)", () => {
    expect(quotaDayStart(at("2026-12-13T10:00:00Z")).toISOString()).toBe("2026-12-13T08:00:00.000Z");
    // 07:59Z is still the previous Pacific day.
    expect(quotaDayStart(at("2026-12-13T07:59:59Z")).toISOString()).toBe("2026-12-12T08:00:00.000Z");
  });

  it("in summer (PDT, UTC-7)", () => {
    expect(quotaDayStart(at("2026-07-01T12:00:00Z")).toISOString()).toBe("2026-07-01T07:00:00.000Z");
  });

  it("on DST change days, midnight keeps the offset it had", () => {
    // 2026-03-08: clocks go forward at 02:00 PST; midnight was still PST.
    expect(quotaDayStart(at("2026-03-08T20:00:00Z")).toISOString()).toBe("2026-03-08T08:00:00.000Z");
    // 2026-11-01: clocks go back at 02:00 PDT; midnight was still PDT.
    expect(quotaDayStart(at("2026-11-01T20:00:00Z")).toISOString()).toBe("2026-11-01T07:00:00.000Z");
  });

  it("honours another zone", () => {
    expect(quotaDayStart(at("2026-12-13T10:00:00Z"), "UTC").toISOString()).toBe("2026-12-13T00:00:00.000Z");
  });
});

describe("decideSlot", () => {
  it("granted when a slot was taken, else day before minute", () => {
    expect(decideSlot({ dayUsed: 10, minuteCount: 3 }, LIMITS)).toEqual({ type: "granted", minuteCount: 3 });
    expect(decideSlot({ dayUsed: 450, minuteCount: null }, LIMITS)).toEqual({ type: "day_exhausted" });
    expect(decideSlot({ dayUsed: 449, minuteCount: null }, LIMITS)).toEqual({ type: "minute_full" });
  });
});

describe("acquireAiSlot", () => {
  it("counts calls per minute: 12 pass, the 13th waits until the next minute", async () => {
    const { store, rows } = memoryStore();
    const now = at("2026-12-13T10:00:20Z");
    for (let i = 0; i < 12; i++) await acquireAiSlot("m", { store, now, limits: LIMITS });

    const err = await errorOf(acquireAiSlot("m", { store, now, limits: LIMITS, random: noJitter }));
    expect(err).toBeInstanceOf(RetryAfterError);
    // 40s to 10:01:00, plus the 1s minimum jitter.
    expect((err as RetryAfterError).retryAfter).toBe("41");
    // The refused call was not counted.
    expect([...rows.values()]).toEqual([12]);
  });

  it("adds a few seconds of jitter, never zero", async () => {
    const { store } = memoryStore();
    const now = at("2026-12-13T10:00:59.000Z");
    const limits = { rpm: 1, rpd: 450 };
    await acquireAiSlot("m", { store, now, limits });
    const low = await errorOf(acquireAiSlot("m", { store, now, limits, random: () => 0 }));
    const high = await errorOf(acquireAiSlot("m", { store, now, limits, random: () => 0.999 }));
    expect((low as RetryAfterError).retryAfter).toBe("2"); // 1s + 1s
    expect((high as RetryAfterError).retryAfter).toBe("5"); // 1s + ~4s
  });

  it("rolls over: a new minute has a fresh budget", async () => {
    const { store } = memoryStore();
    const limits = { rpm: 2, rpd: 450 };
    await acquireAiSlot("m", { store, limits, now: at("2026-12-13T10:00:00Z") });
    await acquireAiSlot("m", { store, limits, now: at("2026-12-13T10:00:59.999Z") });
    await expect(acquireAiSlot("m", { store, limits, now: at("2026-12-13T10:00:59.999Z") })).rejects.toBeInstanceOf(
      RetryAfterError,
    );
    await expect(acquireAiSlot("m", { store, limits, now: at("2026-12-13T10:01:00Z") })).resolves.toBeUndefined();
  });

  it("keeps a budget per model", async () => {
    const { store } = memoryStore();
    const limits = { rpm: 1, rpd: 450 };
    const now = at("2026-12-13T10:00:00Z");
    await acquireAiSlot("text-model", { store, limits, now });
    await expect(acquireAiSlot("embedding-model", { store, limits, now })).resolves.toBeUndefined();
    await expect(acquireAiSlot("text-model", { store, limits, now })).rejects.toBeInstanceOf(RetryAfterError);
  });

  it("over the daily limit: AiQuotaExhaustedError, until Pacific midnight", async () => {
    const { store } = memoryStore();
    const limits = { rpm: 12, rpd: 3 };
    await acquireAiSlot("m", { store, limits, now: at("2026-12-13T09:00:00Z") });
    await acquireAiSlot("m", { store, limits, now: at("2026-12-13T12:00:00Z") });
    await acquireAiSlot("m", { store, limits, now: at("2026-12-13T20:00:00Z") });

    const err = await errorOf(acquireAiSlot("m", { store, limits, now: at("2026-12-14T07:59:00Z") }));
    expect(err).toBeInstanceOf(AiQuotaExhaustedError);
    expect(err).not.toBeInstanceOf(RetryAfterError);
    // 08:00Z = midnight PST: a new quota day.
    await expect(acquireAiSlot("m", { store, limits, now: at("2026-12-14T08:00:00Z") })).resolves.toBeUndefined();
  });

  it("uses GEMINI_RPM / GEMINI_RPD by default", () => {
    expect(defaultLimits()).toEqual({ rpm: 12, rpd: 450 });
  });
});

describe("the SQL store", () => {
  const args = {
    model: "gemini-x",
    windowStart: at("2026-12-13T10:00:00Z"),
    dayStart: at("2026-12-13T08:00:00Z"),
    limits: LIMITS,
  };

  it("takes a slot with one conditional upsert and reads the day in the same statement", () => {
    const { sql, params } = renderSql(takeSlotSql(args));
    expect(sql).toMatch(/INSERT INTO ai_rate_windows \(model, window_start, count\)/);
    expect(sql).toMatch(/ON CONFLICT \(model, window_start\) DO UPDATE SET count = ai_rate_windows\.count \+ 1/);
    expect(sql).toMatch(/WHERE ai_rate_windows\.count < \$\d+::int\s+RETURNING count/);
    expect(sql).toMatch(/sum\(count\)/);
    expect(sql).toMatch(/DELETE FROM ai_rate_windows WHERE model = \$\d+::text AND window_start </);
    expect(params).toEqual([
      "gemini-x",
      "2026-12-12T08:00:00.000Z", // prune: a day before the quota day
      "gemini-x",
      "2026-12-13T08:00:00.000Z",
      "gemini-x",
      "2026-12-13T10:00:00.000Z",
      450,
      12,
    ]);
  });

  it("reads the row: a count when granted, null when refused", async () => {
    execute.mockResolvedValueOnce({ rows: [{ day_used: 7, minute_count: 3 }] });
    await expect(dbRateWindowStore.take(args)).resolves.toEqual({ dayUsed: 7, minuteCount: 3 });
    execute.mockResolvedValueOnce({ rows: [{ day_used: "450", minute_count: null }] });
    await expect(dbRateWindowStore.take(args)).resolves.toEqual({ dayUsed: 450, minuteCount: null });
  });
});

describe("withAiSlot", () => {
  const minuteFull: RateWindowStore = { take: async () => ({ dayUsed: 0, minuteCount: null }) };

  it("takes a slot before the call; in Inngest a full minute throws RetryAfterError and skips the call", async () => {
    const call = vi.fn(async () => "ok");
    await expect(withAiSlot("m", call, { store: minuteFull, limits: LIMITS })).rejects.toBeInstanceOf(RetryAfterError);
    expect(call).not.toHaveBeenCalled();
  });

  it("never calls the model when the day is used up", async () => {
    const call = vi.fn(async () => "ok");
    const dayGone: RateWindowStore = { take: async () => ({ dayUsed: 450, minuteCount: null }) };
    await expect(withAiSlot("m", call, { store: dayGone, limits: LIMITS })).rejects.toBeInstanceOf(
      AiQuotaExhaustedError,
    );
    expect(call).not.toHaveBeenCalled();
  });

  it("in scripts, waits the RetryAfter time and tries again (slot included)", async () => {
    waitOnRateLimits();
    const take = vi
      .fn<RateWindowStore["take"]>()
      .mockResolvedValueOnce({ dayUsed: 5, minuteCount: null }) // minute full
      .mockResolvedValueOnce({ dayUsed: 5, minuteCount: 1 }); // next minute
    const sleep = vi.fn<(ms: number) => Promise<void>>(async () => {});
    const call = vi.fn(async () => "answer");
    const now = at("2026-12-13T10:00:30Z");

    await expect(withAiSlot("m", call, { store: { take }, limits: LIMITS, now, random: noJitter, sleep })).resolves.toBe(
      "answer",
    );
    expect(sleep).toHaveBeenCalledExactlyOnceWith(31_000); // 30s to the minute + 1s
    expect(take).toHaveBeenCalledTimes(2);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("in scripts, a mapped Gemini 429 is waited out too, but other errors are not", async () => {
    waitOnRateLimits();
    const { store } = memoryStore();
    const sleep = vi.fn(async () => {});
    const call = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new RetryAfterError("Gemini 429", 37_000))
      .mockResolvedValueOnce("answer");
    await expect(withAiSlot("m", call, { store, limits: LIMITS, sleep })).resolves.toBe("answer");
    expect(sleep).toHaveBeenCalledWith(37_000);

    const boom = vi.fn(async () => {
      throw new Error("boom");
    });
    await expect(withAiSlot("m", boom, { store, limits: LIMITS, sleep })).rejects.toThrow("boom");
    expect(boom).toHaveBeenCalledTimes(1);
  });
});

describe("retryAfterMs", () => {
  it("reads seconds or an ISO date", () => {
    expect(retryAfterMs(new RetryAfterError("x", 41_000))).toBe(41_000);
    const now = at("2026-12-13T10:00:00Z");
    expect(retryAfterMs(new RetryAfterError("x", at("2026-12-13T10:00:30Z")), now)).toBe(30_000);
  });
});

describe("guardQuota / orNullOnQuota", () => {
  it("turns only the daily limit into a value", async () => {
    await expect(guardQuota(async () => 5)).resolves.toEqual({ status: "ok", value: 5 });
    await expect(
      guardQuota(async () => {
        throw new AiQuotaExhaustedError("m");
      }),
    ).resolves.toEqual({ status: "ai_quota" });
    await expect(
      guardQuota(async () => {
        throw new RetryAfterError("minute full", 1000);
      }),
    ).rejects.toBeInstanceOf(RetryAfterError);
    await expect(
      orNullOnQuota(async () => {
        throw new AiQuotaExhaustedError("m");
      }),
    ).resolves.toBeNull();
  });
});

describe("countAiCalls", () => {
  it("counts every granted call inside it (for the per-message log), not refused ones", async () => {
    const { store } = memoryStore();
    const now = at("2026-12-13T10:00:00Z");
    const limits = { rpm: 2, rpd: 450 };
    const call = () => withAiSlot("m", async () => "ok", { store, limits, now, random: noJitter });

    const result = await countAiCalls(async () => {
      await call();
      await call();
      return "done";
    });
    expect(result).toEqual({ value: "done", aiCalls: 2 });

    // The minute is now full: a refused slot is not a call.
    const refused = await countAiCalls(async () => guardQuota(() => call()).catch(() => "refused"));
    expect(refused).toEqual({ value: "refused", aiCalls: 0 });
  });

  it("calls outside it are not counted, and nested counts stay separate", async () => {
    const { store } = memoryStore();
    const opts = { store, limits: LIMITS, now: at("2026-12-13T10:00:00Z"), random: noJitter };
    await withAiSlot("m", async () => 1, opts);
    const outer = await countAiCalls(async () => {
      await withAiSlot("m", async () => 1, opts);
      return countAiCalls(() => withAiSlot("m", async () => 1, opts));
    });
    expect(outer.aiCalls).toBe(1);
    expect(outer.value.aiCalls).toBe(1);
  });
});
