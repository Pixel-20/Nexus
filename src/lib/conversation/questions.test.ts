import { beforeEach, describe, expect, it, vi } from "vitest";
import { conversationQuestions, items, users } from "@/lib/db/schema";
import { argsOf, createFakeDb, renderSql } from "@/test/fake-db";

const fake = createFakeDb();
vi.mock("@/lib/db/client", () => ({ getDb: () => fake.db }));
vi.mock("@/lib/env", () => ({ env: { MODEL_FAST: "fast" } }));

const q = await import("./questions");
const { findTargetQuestion } = await import("./answer");

const USER = "00000000-0000-4000-8000-000000000001";
const NOW = new Date("2026-12-13T10:00:00Z");

/** A DB row as drizzle would return it. */
function row(overrides: Partial<typeof conversationQuestions.$inferSelect> = {}) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    userId: USER,
    kind: "offer_reminder" as const,
    question: "Add it?",
    options: [
      { id: "yes", label: "Add reminder" },
      { id: "no", label: "No thanks" },
    ],
    context: { itemId: "item-1" },
    status: "open" as const,
    outboundMessageIds: ["wamid.Q"],
    rounds: 1,
    expiresAt: new Date("2026-12-13T11:00:00Z"),
    createdAt: new Date("2026-12-13T09:00:00Z"),
    resolvedAt: null,
    ...overrides,
  };
}

const spec = { kind: "link_note" as const, question: "What about this link?", options: [], context: { itemId: "item-2" } };

beforeEach(() => {
  fake.reset();
  vi.restoreAllMocks();
  vi.spyOn(console, "info").mockImplementation(() => {});
});

describe("openQuestion", () => {
  it("inserts with a 2-hour expiry when nothing is open", async () => {
    fake.queue([]); // no open question
    fake.queueBatch([[row({ id: "new", kind: "link_note", options: [] })]]);

    const created = await q.openQuestion(USER, spec, NOW);

    expect(created.id).toBe("new");
    expect(fake.batches).toHaveLength(1);
    const [insert] = fake.batches[0];
    expect(insert.kind).toBe("insert");
    expect(argsOf(insert, "values")?.[0]).toMatchObject({
      userId: USER,
      kind: "link_note",
      rounds: 1,
      expiresAt: new Date("2026-12-13T12:00:00Z"),
    });
  });

  it("supersedes the open question, applying its safe default, in the same batch before the insert", async () => {
    const old = row();
    fake.queue([old]);
    fake.queueBatch([[{ id: old.id }], [row({ id: "new" })]]);
    const defaultAction = vi.spyOn(q.SAFE_DEFAULT_ACTIONS, "offer_reminder");

    await q.openQuestion(USER, spec, NOW);

    expect(defaultAction).toHaveBeenCalledWith(fake.db, expect.objectContaining({ id: old.id, kind: "offer_reminder" }));
    const [close, insert] = fake.batches[0];
    expect(close.kind).toBe("update");
    expect(argsOf(close, "set")?.[0]).toMatchObject({ status: "superseded" });
    const where = renderSql(argsOf(close, "where")?.[0]);
    expect(where.params).toEqual(expect.arrayContaining([old.id, USER, "open"]));
    expect(insert.kind).toBe("insert");
  });

  it("rejects an invalid spec before touching the DB", async () => {
    await expect(q.openQuestion(USER, { ...spec, options: [{ id: "a:b", label: "x" }] }, NOW)).rejects.toThrow();
    expect(fake.ops).toHaveLength(0);
  });
});

describe("getOpenQuestion (lazy expiry)", () => {
  it("returns the open question while it is live", async () => {
    fake.queue([row()]);
    const open = await q.getOpenQuestion(USER, NOW);
    expect(open).toMatchObject({ id: row().id, status: "open", expiresAt: "2026-12-13T11:00:00.000Z" });
    expect(fake.batches).toHaveLength(0);
    // Scoped to the user and to status open.
    expect(renderSql(argsOf(fake.ops[0], "where")?.[0]).params).toEqual([USER, "open"]);
  });

  it("marks an expired question expired (with its safe default) and returns null", async () => {
    fake.queue([row({ expiresAt: new Date("2026-12-13T09:59:00Z") })]);
    const defaultAction = vi.spyOn(q.SAFE_DEFAULT_ACTIONS, "offer_reminder");

    expect(await q.getOpenQuestion(USER, NOW)).toBeNull();
    expect(defaultAction).toHaveBeenCalledOnce();
    expect(argsOf(fake.batches[0][0], "set")?.[0]).toMatchObject({ status: "expired" });
  });

  it("returns null when nothing is open", async () => {
    fake.queue([]);
    expect(await q.getOpenQuestion(USER, NOW)).toBeNull();
  });
});

describe("resolveQuestion", () => {
  it("is a single conditional UPDATE … RETURNING scoped to id, user and status open", async () => {
    fake.queue([row({ status: "answered" })]);
    const resolved = await q.resolveQuestion(row().id, USER, "answered");
    expect(resolved?.status).toBe("answered");
    const op = fake.ops[0];
    expect(op.kind).toBe("update");
    expect(renderSql(argsOf(op, "where")?.[0]).params).toEqual([row().id, USER, "open"]);
    expect(op.calls.some((c) => c.method === "returning")).toBe(true);
  });

  it("returns null when the question was already resolved (a retry can't answer twice)", async () => {
    fake.queue([]);
    expect(await q.resolveQuestion(row().id, USER, "answered")).toBeNull();
  });
});

describe("claimAnswer", () => {
  const question = { ...row(), expiresAt: "", createdAt: "", resolvedAt: null } as unknown as Parameters<typeof q.claimAnswer>[0];

  it("claims an unanswered question and records which inbound message answered it", async () => {
    fake.queue([row({ status: "answered" })]);
    expect(await q.claimAnswer(question, "inbound-1")).toBe("claimed");
    const set = argsOf(fake.ops[0], "set")?.[0] as { context: unknown };
    expect(renderSql(set.context).params).toEqual([JSON.stringify({ answeredBy: "inbound-1" })]);
  });

  it("lets a retried step of the same message redo its (idempotent) action", async () => {
    fake.queue([], [{ status: "answered", context: { answeredBy: "inbound-1" } }]);
    expect(await q.claimAnswer(question, "inbound-1")).toBe("retry");
  });

  it("refuses a second, different answer", async () => {
    fake.queue([], [{ status: "answered", context: { answeredBy: "inbound-1" } }]);
    expect(await q.claimAnswer(question, "inbound-2")).toBe("taken");
  });
});

describe("findTargetQuestion", () => {
  const tapOf = (data: string) => ({ tap: { data, unreadable: false } });

  it("maps context.id to the question that message asked (even if superseded)", async () => {
    fake.queue([row({ status: "superseded" })]);
    const target = await findTargetQuestion(USER, { text: "the 6th", replyToMessageId: "wamid.Q" }, NOW);
    expect(target).toMatchObject({ via: "context", question: { status: "superseded" } });
    const where = renderSql(argsOf(fake.ops[0], "where")?.[0]);
    expect(where.sql).toContain("any(");
    expect(where.params).toEqual(expect.arrayContaining([USER, "wamid.Q", "open", "superseded", "expired"]));
    expect(where.params).not.toContain("answered");
  });

  it("falls back to the open question when context.id is not one of our questions", async () => {
    fake.queue([], [row()]);
    const target = await findTargetQuestion(USER, { text: "1", replyToMessageId: "wamid.OTHER" }, NOW);
    expect(target?.via).toBe("open");
  });

  it("finds a tapped question by its button id, scoped to the user", async () => {
    fake.queue([row()]);
    const target = await findTargetQuestion(USER, tapOf(`${row().id}:yes`), NOW);
    expect(target?.via).toBe("button");
    expect(renderSql(argsOf(fake.ops[0], "where")?.[0]).params).toEqual(expect.arrayContaining([USER, row().id]));
  });

  it("finds a Telegram tap by its compact (dash-less) button id", async () => {
    fake.queue([row()]);
    const target = await findTargetQuestion(USER, tapOf(`${row().id.replace(/-/g, "")}:yes`), NOW);
    expect(target?.via).toBe("button");
    expect(renderSql(argsOf(fake.ops[0], "where")?.[0]).params).toEqual(expect.arrayContaining([USER, row().id]));
  });

  it("never falls back to the open question for a tap", async () => {
    fake.queue([]);
    expect(await findTargetQuestion(USER, tapOf(`${row().id}:yes`), NOW)).toBeNull();
    expect(fake.ops).toHaveLength(1);
    // A button id whose question part is not a uuid is not even looked up.
    expect(await findTargetQuestion(USER, tapOf("x:yes"), NOW)).toBeNull();
    expect(fake.ops).toHaveLength(1);
  });
});

describe("validateInterpretation", () => {
  const question = { options: [{ id: "yes", label: "Add" }, { id: "no", label: "No" }] };

  it("keeps an optionId only if it belongs to the question", () => {
    expect(q.validateInterpretation(question, { relation: "answer", optionId: "yes", freeText: null }).optionId).toBe("yes");
    expect(q.validateInterpretation(question, { relation: "answer", optionId: "delete_all", freeText: " " })).toEqual({
      relation: "answer",
      optionId: null,
      freeText: null,
    });
  });
});

describe("list memory", () => {
  it("rememberList stores type, ids and time on the user's row", async () => {
    await q.rememberList(USER, "search", ["a", "b"], NOW);
    const op = fake.ops[0];
    expect(op.table).toBe(users);
    expect(argsOf(op, "set")?.[0]).toEqual({ lastList: { type: "search", ids: ["a", "b"], shownAt: NOW.toISOString() } });
    expect(renderSql(argsOf(op, "where")?.[0]).params).toEqual([USER]);
  });

  it("listItemAt reads it back, honouring type and age", async () => {
    const lastList = { type: "search", ids: ["a", "b"], shownAt: "2026-12-13T09:00:00Z" };
    fake.queue([{ lastList }], [{ lastList }], [{ lastList: { ...lastList, shownAt: "2026-12-12T09:00:00Z" } }]);
    expect(await q.listItemAt(USER, "search", 2, NOW)).toBe("b");
    expect(await q.listItemAt(USER, "reminders", 2, NOW)).toBeNull();
    expect(await q.listItemAt(USER, "search", 2, NOW)).toBeNull();
  });
});

describe("round-2 AM/PM date_pick keeps the chosen day", () => {
  const amPm = () =>
    row({
      kind: "date_pick",
      rounds: 2,
      options: [
        { id: "d1", label: "Mon 14 Dec, 8:00 AM" },
        { id: "d2", label: "Mon 14 Dec, 8:00 PM" },
      ],
      context: {
        inboundMessageId: "inbound-1",
        itemId: "item-1",
        title: "Dentist",
        candidates: {
          d1: { startAt: "2026-12-14T08:00:00+05:30", allDay: false },
          d2: { startAt: "2026-12-14T20:00:00+05:30", allDay: false },
        },
        fallbackDay: { startAt: "2026-12-14T00:00:00+05:30", allDay: true },
      },
    });
  const keptDay = { title: "Dentist", startAt: "2026-12-14T00:00:00+05:30", allDay: true };

  /** The day is appended to the item's dates, only if it has none for this title and has room. */
  function expectKeepsDay(keep: Parameters<typeof argsOf>[0]) {
    const set = argsOf(keep, "set")?.[0] as { suggestedReminders: unknown };
    const appended = renderSql(set.suggestedReminders);
    expect(appended.sql).toContain('"suggested_reminders" ||');
    expect(appended.params).toEqual([JSON.stringify([keptDay])]);
    const where = renderSql(argsOf(keep, "where")?.[0]);
    expect(where.sql).toContain("not (");
    expect(where.sql).toContain("@>");
    expect(where.sql).toContain("jsonb_array_length");
    expect(where.params).toEqual(expect.arrayContaining(["item-1", USER, JSON.stringify([{ title: "Dentist" }]), 3]));
  }

  it("on expiry: close, then the all-day day on the item, in one batch", async () => {
    fake.queue([{ ...amPm(), expiresAt: new Date("2026-12-13T09:59:00Z") }]);
    expect(await q.getOpenQuestion(USER, NOW)).toBeNull();
    const [close, keep] = fake.batches[0];
    expect(argsOf(close, "set")?.[0]).toMatchObject({ status: "expired" });
    expect(keep.table).toBe(items);
    expectKeepsDay(keep);
  });

  it("when superseded by a new question: same, before the insert", async () => {
    fake.queue([amPm()]);
    fake.queueBatch([[{ id: amPm().id }], [], [row({ id: "new" })]]);
    await q.openQuestion(USER, spec, NOW);
    const [close, keep, insert] = fake.batches[0];
    expect(argsOf(close, "set")?.[0]).toMatchObject({ status: "superseded" });
    expectKeepsDay(keep);
    expect(insert.kind).toBe("insert");
  });
});
