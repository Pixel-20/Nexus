import { RetryAfterError } from "inngest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { inboundMessages } from "@/lib/db/schema";
import { argsOf, createFakeDb, renderSql } from "@/test/fake-db";

const fake = createFakeDb();
const { sendText } = vi.hoisted(() => ({ sendText: vi.fn() }));
// The NOT EXISTS subquery is built with drizzle's real query builder, so the where clause renders.
vi.mock("@/lib/db/client", async () => {
  const { QueryBuilder } = await import("drizzle-orm/pg-core");
  return { getDb: () => ({ ...fake.db, select: (fields: never) => new QueryBuilder().select(fields) }) };
});
vi.mock("./send", () => ({ sendText }));

const { claimWaitNotice, sendWaitNotice, waitNoticeText, waitSeconds } = await import("./wait-notice");

const USER = "00000000-0000-4000-8000-000000000001";
const INBOUND = "00000000-0000-4000-8000-000000000002";
const NOW = new Date("2026-12-13T10:00:30Z");

beforeEach(() => {
  fake.reset();
  sendText.mockReset();
  sendText.mockResolvedValue({ status: "sent", messageIds: ["m1"] });
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("waitNoticeText / waitSeconds", () => {
  it("says roughly how long, from the RetryAfterError", () => {
    expect(waitNoticeText(32)).toBe("⏳ I'm a bit busy right now — I'll reply in about 32 seconds.");
    expect(waitSeconds(new RetryAfterError("minute full", 31_200))).toBe(32);
    expect(waitSeconds(new RetryAfterError("x", 10))).toBe(1);
  });
});

describe("claimWaitNotice", () => {
  it("one conditional UPDATE: this message (the user's), not yet notified, and no notice for the user in the last minute", async () => {
    fake.queue([{ id: INBOUND }]);
    expect(await claimWaitNotice(USER, INBOUND, NOW)).toBe(true);

    const op = fake.ops[0];
    expect(op.kind).toBe("update");
    expect(op.table).toBe(inboundMessages);
    expect(argsOf(op, "set")?.[0]).toEqual({ notifiedWaitAt: NOW });
    const where = renderSql(argsOf(op, "where")?.[0]);
    expect(where.sql).toContain('"inbound_messages"."notified_wait_at" is null');
    expect(where.sql).toMatch(/not exists \(select .* from "inbound_messages" "recent_notice" where \("recent_notice"\."user_id" = \$\d+ and "recent_notice"\."notified_wait_at" > \$\d+\)\)/);
    expect(where.params).toEqual([INBOUND, USER, USER, new Date("2026-12-13T09:59:30Z").toISOString()]);
  });

  it("false when the row didn't qualify (already notified, or another notice this minute)", async () => {
    fake.queue([]);
    expect(await claimWaitNotice(USER, INBOUND, NOW)).toBe(false);
  });
});

describe("sendWaitNotice", () => {
  const wait = new RetryAfterError("AI rate limit (fast): minute full", 31_000);

  it("claims, then sends the notice once, never queued as a pending note", async () => {
    fake.queue([{ id: INBOUND }]);
    expect(await sendWaitNotice(USER, INBOUND, wait, NOW)).toBe(true);
    expect(sendText).toHaveBeenCalledExactlyOnceWith(USER, waitNoticeText(31), { queueIfClosed: false });
  });

  it("a retry of the same step (already claimed) sends nothing", async () => {
    fake.queue([{ id: INBOUND }], []);
    await sendWaitNotice(USER, INBOUND, wait, NOW);
    await sendWaitNotice(USER, INBOUND, wait, new Date(NOW.getTime() + 35_000));
    expect(sendText).toHaveBeenCalledTimes(1);
  });

  it("never throws: a failed send is logged and ignored, so the step's own error is rethrown", async () => {
    fake.queue([{ id: INBOUND }]);
    sendText.mockRejectedValueOnce(new Error("network"));
    await expect(sendWaitNotice(USER, INBOUND, wait, NOW)).resolves.toBe(false);
    fake.queue(new Error("db down"));
    await expect(sendWaitNotice(USER, INBOUND, wait, NOW)).resolves.toBe(false);
  });
});
