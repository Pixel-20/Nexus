import { beforeEach, describe, expect, it, vi } from "vitest";
import { items } from "@/lib/db/schema";
import { argsOf, createFakeDb, renderSql } from "@/test/fake-db";

const fake = createFakeDb();
const mocks = vi.hoisted(() => ({
  understand: vi.fn(),
  createRemindersForItem: vi.fn(),
  analyzeText: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({ getDb: () => fake.db }));
vi.mock("@/lib/env", () => ({ env: { MODEL_FAST: "fast", DEFAULT_TIMEZONE: "Asia/Kolkata" } }));
vi.mock("@/lib/ai/understand", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/understand")>()),
  understand: mocks.understand,
}));
vi.mock("@/lib/ai/analyze", () => ({ analyzeText: mocks.analyzeText }));
vi.mock("@/lib/calendar/item-reminder", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/calendar/item-reminder")>()),
  createRemindersForItem: mocks.createRemindersForItem,
}));

const { answerQuestion, withDate, keptDayReply, ALREADY_ANSWERED_REPLY, KEPT_NOTE_REPLY, NOT_UNDERSTOOD_REPLY, ROUNDS_EXHAUSTED_REPLY, SKIP_REPLY, stripNote, unreadableTapReply, VOICE_KEPT_REPLY } =
  await import("./answer");
const { SAFE_DEFAULT_ACTIONS, QUESTION_KINDS } = await import("./questions");
const { QUESTION_REPLY } = await import("@/lib/ingest/item");
const kinds = await import("./kinds");
const guards = await import("@/lib/ai/date-guards");
const itemReminder = await vi.importActual<typeof import("@/lib/calendar/item-reminder")>("@/lib/calendar/item-reminder");
const { reminders } = await import("@/lib/db/schema");
type Question = import("./match").Question;

const USER = "00000000-0000-4000-8000-000000000001";
const NOW = new Date("2026-12-13T10:00:00Z");
const TZ = "Asia/Kolkata";
const ctx = { userId: USER, inboundMessageId: "inbound-2", timezone: TZ, now: NOW };

function question(overrides: Partial<Question> = {}): Question {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    userId: USER,
    kind: "offer_reminder",
    question: "Add it?",
    options: [
      { id: "yes", label: "Add reminder" },
      { id: "no", label: "No thanks" },
    ],
    context: { inboundMessageId: "inbound-1", itemId: "item-1" },
    status: "open",
    outboundMessageIds: ["wamid.Q"],
    rounds: 1,
    expiresAt: "2026-12-13T11:00:00.000Z",
    createdAt: "2026-12-13T09:00:00.000Z",
    resolvedAt: null,
    ...overrides,
  };
}

/** The claim UPDATE succeeds (returns the answered row). */
const claimOk = () => fake.queue([{ ...question(), status: "answered", expiresAt: new Date(), createdAt: new Date() }]);

beforeEach(() => {
  fake.reset();
  vi.restoreAllMocks();
  mocks.understand.mockReset();
  mocks.createRemindersForItem.mockReset();
  mocks.analyzeText.mockReset();
  vi.spyOn(console, "info").mockImplementation(() => {});
});

describe("safe defaults", () => {
  it.each(QUESTION_KINDS)("skip on %s applies its safe default, cancels it and replies 'Okay.'", async (kind) => {
    const action = vi.spyOn(SAFE_DEFAULT_ACTIONS, kind);
    const plan = await answerQuestion(question({ kind }), { optionId: null, text: null, skip: true }, ctx);
    expect(plan).toEqual({ reply: SKIP_REPLY, question: null });
    expect(action).toHaveBeenCalledOnce();
    expect(argsOf(fake.batches[0][0], "set")?.[0]).toMatchObject({ status: "cancelled" });
  });

  it.each(QUESTION_KINDS)("the %s default writes nothing (data was saved before asking)", (kind) => {
    expect(SAFE_DEFAULT_ACTIONS[kind](fake.db as never, question({ kind }))).toEqual([]);
  });
});

describe("rounds", () => {
  it("re-asks once when the reply answers but matches no option", async () => {
    fake.queue([{ ...question(), status: "superseded", expiresAt: new Date(), createdAt: new Date() }]);
    const plan = await answerQuestion(question(), { optionId: null, text: "hmm maybe" }, ctx);
    expect(plan.reply).toBe(NOT_UNDERSTOOD_REPLY);
    expect(plan.question).toMatchObject({ kind: "offer_reminder", rounds: 2, options: question().options });
    expect(argsOf(fake.ops[0], "set")?.[0]).toMatchObject({ status: "superseded" });
  });

  it("uses the safe default after the second round", async () => {
    const action = vi.spyOn(SAFE_DEFAULT_ACTIONS, "date_pick");
    const plan = await answerQuestion(question({ kind: "date_pick", rounds: 2 }), { optionId: null, text: "?" }, ctx);
    expect(plan).toEqual({ reply: ROUNDS_EXHAUSTED_REPLY.date_pick, question: null });
    expect(action).toHaveBeenCalledOnce();
  });
});

describe("claiming", () => {
  it("does nothing when another message already answered it", async () => {
    fake.queue([], [{ status: "answered", context: { answeredBy: "inbound-other" } }]);
    const plan = await answerQuestion(question(), { optionId: "yes", text: null }, ctx);
    expect(plan).toEqual({ reply: ALREADY_ANSWERED_REPLY });
    expect(mocks.createRemindersForItem).not.toHaveBeenCalled();
  });
});

describe("intent_unclear", () => {
  const q = question({
    kind: "intent_unclear",
    options: [
      { id: "keep", label: "Keep note" },
      { id: "search", label: "Search memory" },
      { id: "reminder", label: "Set reminder" },
    ],
    context: { inboundMessageId: "inbound-1", itemId: "item-1", text: "cafe name?" },
  });

  it("keep: leaves the note alone", async () => {
    claimOk();
    expect(await answerQuestion(q, { optionId: "keep", text: null }, ctx)).toEqual({ reply: KEPT_NOTE_REPLY });
    expect(fake.ops.filter((o) => o.table === items)).toHaveLength(0);
  });

  it("search: archives the saved note (scoped to the user) and runs the search handler", async () => {
    claimOk();
    expect(await answerQuestion(q, { optionId: "search", text: null }, ctx)).toEqual({ reply: QUESTION_REPLY });
    const archive = fake.ops.find((o) => o.table === items);
    expect(argsOf(archive, "set")?.[0]).toEqual({ status: "archived" });
    expect(renderSql(argsOf(archive, "where")?.[0]).params).toEqual(["item-1", USER]);
  });
});

describe("offer_reminder", () => {
  const dentist = { title: "Dentist", startAt: "2026-12-19T18:00:00+05:30", allDay: false };
  const oneDate = question({ context: { inboundMessageId: "inbound-1", itemId: "item-1", reminders: [dentist] } });

  it("yes: creates the reminder and asks the caller to emit reminder/created", async () => {
    claimOk();
    mocks.createRemindersForItem.mockResolvedValue({
      status: "ok",
      dates: [{ status: "created", reminderId: "rem-1", reminderStatus: "pending_calendar", title: "Dentist", when: "Sat 19 Dec, 6:00 PM" }],
    });
    const plan = await answerQuestion(oneDate, { optionId: "yes", text: null }, ctx);
    expect(mocks.createRemindersForItem).toHaveBeenCalledWith(USER, "item-1", [dentist], NOW);
    expect(plan).toEqual({ reply: "Adding *Dentist* (Sat 19 Dec, 6:00 PM) to Google Calendar…", reminderCreatedIds: ["rem-1"] });
  });

  it("a question opened before multiple dates (context.reminder) still works", async () => {
    claimOk();
    mocks.createRemindersForItem.mockResolvedValue({ status: "ok", dates: [] });
    await answerQuestion(question({ context: { inboundMessageId: "inbound-1", itemId: "item-1", reminder: dentist } }), { optionId: "yes", text: null }, ctx);
    expect(mocks.createRemindersForItem).toHaveBeenCalledWith(USER, "item-1", [dentist], NOW);
  });

  it("no: nothing is created", async () => {
    claimOk();
    expect((await answerQuestion(oneDate, { optionId: "no", text: null }, ctx)).reply).toBe("Okay, no reminder.");
    expect(mocks.createRemindersForItem).not.toHaveBeenCalled();
  });

  describe("two dates", () => {
    const proposal = { title: "Submit research proposal", startAt: "2026-12-15T00:00:00+05:30", allDay: true };
    const movies = { title: "Movies", startAt: "2026-12-18T00:00:00+05:30", allDay: true };
    const spec = kinds.offerReminderSpec({ inboundMessageId: "inbound-1", itemId: "item-1", reminders: [proposal, movies] }, TZ);
    const q = question({ question: spec.question, options: spec.options, context: spec.context });

    beforeEach(() => mocks.createRemindersForItem.mockImplementation(itemReminder.createRemindersForItem));

    it("Add all creates two reminders rows, each with its own title, linked to the item", async () => {
      claimOk();
      fake.queue(
        [{ id: "item-1", timezone: TZ }], // the item (active, the user's)
        [], // no reminders for it yet
        [{ id: "rem-1", status: "pending_calendar" }],
        [{ id: "rem-2", status: "pending_calendar" }],
      );
      const plan = await answerQuestion(q, { optionId: "yes", text: null }, ctx);

      const inserts = fake.ops.filter((o) => o.kind === "insert" && o.table === reminders);
      expect(inserts.map((o) => argsOf(o, "values")?.[0])).toEqual([
        expect.objectContaining({ userId: USER, itemId: "item-1", title: "Submit research proposal", allDay: true, status: "pending_calendar" }),
        expect.objectContaining({ userId: USER, itemId: "item-1", title: "Movies", allDay: true, status: "pending_calendar" }),
      ]);
      expect(plan).toEqual({
        reply: "Adding 2 dates to Google Calendar…\n• *Submit research proposal* — Tue 15 Dec\n• *Movies* — Fri 18 Dec",
        reminderCreatedIds: ["rem-1", "rem-2"],
      });
    });

    it("'2 only' creates just that date", async () => {
      claimOk();
      fake.queue([{ id: "item-1", timezone: TZ }], [], [{ id: "rem-2", status: "pending_calendar" }]);
      const plan = await answerQuestion(q, { optionId: "r2", text: null }, ctx);
      const inserts = fake.ops.filter((o) => o.kind === "insert" && o.table === reminders);
      expect(inserts.map((o) => (argsOf(o, "values")?.[0] as { title: string }).title)).toEqual(["Movies"]);
      expect(plan.reminderCreatedIds).toEqual(["rem-2"]);
    });

    it("a retried step never adds a date twice", async () => {
      claimOk();
      fake.queue(
        [{ id: "item-1", timezone: TZ }],
        [{ id: "rem-1", status: "pending_calendar", title: "Submit research proposal", startAt: new Date(proposal.startAt), allDay: true }],
        [{ id: "rem-2", status: "pending_calendar" }],
      );
      const plan = await answerQuestion(q, { optionId: "yes", text: null }, ctx);
      expect(fake.ops.filter((o) => o.kind === "insert")).toHaveLength(1);
      expect(plan.reminderCreatedIds).toEqual(["rem-1", "rem-2"]);
    });
  });
});

describe("date_pick", () => {
  const q = question({
    kind: "date_pick",
    options: [
      { id: "d1", label: "Tue 5 Jan" },
      { id: "d2", label: "Sat 5 Dec" },
    ],
    context: {
      inboundMessageId: "inbound-1",
      itemId: "item-1",
      title: "Exam",
      candidates: {
        d1: { startAt: "2027-01-05T00:00:00+05:30", allDay: true },
        d2: { startAt: "2026-12-05T00:00:00+05:30", allDay: true },
      },
    },
  });

  it("adds the date to the item's suggested_reminders, then offers to add it", async () => {
    claimOk();
    fake.queue([{ suggestedReminders: [] }]);
    const plan = await answerQuestion(q, { optionId: "d1", text: null }, ctx);
    const update = fake.ops.find((o) => o.table === items && o.kind === "update");
    expect(argsOf(update, "set")?.[0]).toEqual({
      suggestedReminders: [{ title: "Exam", startAt: "2027-01-05T00:00:00+05:30", allDay: true }],
    });
    expect(renderSql(argsOf(update, "where")?.[0]).params).toEqual(["item-1", USER]);
    expect(plan.reply).toBeNull();
    expect(plan.question).toMatchObject({
      kind: "offer_reminder",
      question: "📅 Got it: Tue 5 Jan. Add it to your Google Calendar?",
    });
    expect(plan.question?.rounds).toBeUndefined(); // a new topic starts at round 1
  });

  it("refuses a date in the past", async () => {
    claimOk();
    const plan = await answerQuestion(q, { optionId: "d2", text: null }, ctx);
    expect(plan.reply).toMatch(/already passed/);
    expect(fake.ops.find((o) => o.table === items)).toBeUndefined();
  });
});

describe("date_pick with several dates in the message", () => {
  const proposal = { title: "Submit research proposal", startAt: "2026-12-15T00:00:00+05:30", allDay: true };
  const exam = {
    title: "Exam",
    question: "Which 5th is the exam?",
    options: [
      { label: "5 Jan", startAt: "2027-01-05T00:00:00+05:30", allDay: true },
      { label: "5 Feb", startAt: "2027-02-05T00:00:00+05:30", allDay: true },
    ],
  };
  const fees = { ...exam, title: "Pay fees", question: "Which 9th?" };
  const base = { inboundMessageId: "inbound-1", itemId: "item-1", originalText: "proposal on 15 Dec, exam on the 5th, fees on the 9th" };
  const ask = (spec: import("./match").QuestionSpec) =>
    question({ kind: spec.kind, question: spec.question, options: spec.options, context: spec.context, rounds: spec.rounds ?? 1 });

  it("one ambiguous + one clear: the picked date joins the clear one, then both are offered", async () => {
    const q = ask(kinds.dateFollowUp(base, [exam], [proposal], TZ)!);
    expect(q.question).toMatch(/^📅 Exam — Which 5th is the exam\?/);
    claimOk();
    fake.queue([{ suggestedReminders: [proposal] }]);
    const plan = await answerQuestion(q, { optionId: "d1", text: null }, ctx);

    const update = fake.ops.find((o) => o.table === items && o.kind === "update");
    expect(argsOf(update, "set")?.[0]).toEqual({
      suggestedReminders: [proposal, { title: "Exam", startAt: "2027-01-05T00:00:00+05:30", allDay: true }],
    });
    expect(plan.question?.kind).toBe("offer_reminder");
    expect(plan.question?.question).toBe(
      "📅 Found 2 dates:\n1) Submit research proposal — Tue 15 Dec\n2) Exam — Tue 5 Jan\nAdd to your calendar?",
    );
    expect(plan.question?.options.map((o) => o.label)).toEqual(["Add all", "1 only", "2 only", "No thanks"]);
  });

  it("two ambiguous dates are asked one at a time", async () => {
    const q = ask(kinds.dateFollowUp(base, [exam, fees], [], TZ)!);
    claimOk();
    fake.queue([{ suggestedReminders: [] }]);
    const plan = await answerQuestion(q, { optionId: "d2", text: null }, ctx);
    expect(plan.question).toMatchObject({ kind: "date_pick", context: { title: "Pay fees", multipleDates: true } });
    expect(plan.question?.question).toMatch(/^📅 Pay fees — Which 9th\?/);
    expect(plan.question?.rounds).toBeUndefined(); // each date gets its own 2 rounds
  });

  it("skipping one date goes on to the next, and its safe default applies", async () => {
    const q = ask(kinds.dateFollowUp(base, [exam], [proposal], TZ)!);
    fake.queue([{ suggestedReminders: [proposal] }]);
    const plan = await answerQuestion(q, { optionId: null, text: null, skip: true }, ctx);
    expect(plan.reply).toBe(SKIP_REPLY);
    expect(plan.question).toMatchObject({ kind: "offer_reminder", context: { reminders: [proposal] } });
  });

  it("withDate adds a date once, and never past 3", () => {
    const d = (title: string) => ({ title, startAt: "2027-01-05T00:00:00+05:30", allDay: true });
    expect(withDate([d("a")], d("a"))).toEqual([d("a")]);
    expect(withDate([d("a")], d("b"))).toEqual([d("a"), d("b")]);
    expect(withDate([d("a"), d("b"), d("c")], d("e"))).toHaveLength(3);
  });
});

describe("date_pick: AM/PM as round 2", () => {
  const { applyDateGuards } = guards;
  const text = "dentist next Monday at 8";
  const base = { inboundMessageId: "inbound-1", itemId: "item-1", title: "Dentist", originalText: text };

  /** What understand() asks for "next Monday at 8" on Sunday 13 Dec (the model chose 08:00). */
  function whichMonday(): Question {
    const guarded = applyDateGuards(
      { text, suggestedReminder: { title: "Dentist", startAt: "2026-12-14T08:00:00+05:30", allDay: false }, dateQuestion: null },
      NOW,
      TZ,
    );
    expect(guarded.guard).toBe("next_weekday_soon");
    const spec = kinds.datePickSpec(base, guarded.dateQuestion!, TZ);
    return question({ kind: spec.kind, question: spec.question, options: spec.options, context: spec.context, rounds: 1 });
  }

  it("which Monday → 8 AM or 8 PM → offer_reminder", async () => {
    claimOk();
    const round1 = await answerQuestion(whichMonday(), { optionId: "d1", text: "Mon 14 Dec, 8:00 AM" }, ctx);
    expect(round1.reply).toBeNull();
    expect(round1.question).toMatchObject({ kind: "date_pick", rounds: 2 });
    expect(round1.question?.question).toMatch(/^8 in the morning or the evening\?/);
    expect(round1.question?.context).toMatchObject({
      itemId: "item-1",
      title: "Dentist",
      originalText: text,
      candidates: {
        d1: { startAt: "2026-12-14T08:00:00+05:30", allDay: false },
        d2: { startAt: "2026-12-14T20:00:00+05:30", allDay: false },
      },
    });
    // Nothing stored until the time is settled; the day is kept for the safe default.
    expect(fake.ops.find((o) => o.table === items)).toBeUndefined();
    expect(round1.question?.context).toMatchObject({ fallbackDay: { startAt: "2026-12-14T00:00:00+05:30", allDay: true } });

    fake.reset();
    claimOk();
    const spec = round1.question!;
    const round2 = question({ kind: "date_pick", question: spec.question, options: spec.options, context: spec.context, rounds: spec.rounds });
    const plan = await answerQuestion(round2, { optionId: "d2", text: null }, ctx);
    const update = fake.ops.find((o) => o.table === items && o.kind === "update");
    expect(argsOf(update, "set")?.[0]).toEqual({
      suggestedReminders: [{ title: "Dentist", startAt: "2026-12-14T20:00:00+05:30", allDay: false }],
    });
    expect(plan.reply).toBeNull();
    expect(plan.question).toMatchObject({ kind: "offer_reminder" });
    expect(plan.question?.question).toMatch(/8:00 PM/);
    expect(plan.question?.rounds).toBeUndefined();
  });

  it("goes straight to offer_reminder when the original text had am/pm", async () => {
    claimOk();
    const q = whichMonday();
    const plan = await answerQuestion(
      { ...q, context: { ...(q.context as object), originalText: "dentist next Monday at 8pm" } },
      { optionId: "d2", text: null },
      ctx,
    );
    expect(plan.question).toMatchObject({ kind: "offer_reminder" });
  });

  it("uses a typed answer that settles the time", async () => {
    claimOk();
    const plan = await answerQuestion(
      whichMonday(),
      { optionId: null, text: "the 21st, 8pm", date: { startAt: "2026-12-21T20:00:00+05:30", allDay: false } },
      ctx,
    );
    expect(plan.question).toMatchObject({ kind: "offer_reminder" });
  });

  it("doesn't ask again after round 2", async () => {
    claimOk();
    const plan = await answerQuestion({ ...whichMonday(), rounds: 2 }, { optionId: "d1", text: null }, ctx);
    expect(plan.question).toMatchObject({ kind: "offer_reminder" });
  });

  it("doesn't re-ask when the question was already about the time (same day)", async () => {
    claimOk();
    const q = question({
      kind: "date_pick",
      options: [
        { id: "d1", label: "Mon 14 Dec, 8:00 AM" },
        { id: "d2", label: "Mon 14 Dec, 8:00 PM" },
      ],
      context: {
        ...base,
        originalText: "team meeting tomorrow at 8",
        candidates: {
          d1: { startAt: "2026-12-14T08:00:00+05:30", allDay: false },
          d2: { startAt: "2026-12-14T20:00:00+05:30", allDay: false },
        },
      },
    });
    const plan = await answerQuestion(q, { optionId: "d1", text: null }, ctx);
    expect(plan.question).toMatchObject({ kind: "offer_reminder" });
  });
});

describe("date_pick: round-2 AM/PM question closed without an answer", () => {
  const round2 = question({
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
      originalText: "dentist next Monday at 8",
      candidates: {
        d1: { startAt: "2026-12-14T08:00:00+05:30", allDay: false },
        d2: { startAt: "2026-12-14T20:00:00+05:30", allDay: false },
      },
      fallbackDay: { startAt: "2026-12-14T00:00:00+05:30", allDay: true },
    },
  });

  it("the safe default adds the chosen day to the item, all-day, only if closed unanswered and that date isn't there yet", () => {
    const [update] = SAFE_DEFAULT_ACTIONS.date_pick(fake.db as never, round2) as unknown as { __op: import("@/test/fake-db").Op }[];
    const op = update.__op;
    expect(op.table).toBe(items);
    const set = renderSql((argsOf(op, "set")?.[0] as { suggestedReminders: unknown }).suggestedReminders);
    expect(set.params).toEqual([JSON.stringify([{ title: "Dentist", startAt: "2026-12-14T00:00:00+05:30", allDay: true }])]);
    const where = renderSql(argsOf(op, "where")?.[0]);
    expect(where.sql).toContain('"items"."user_id" = $');
    expect(where.sql).toContain('not ("items"."suggested_reminders" @>');
    expect(where.sql).toMatch(/exists \(select 1 from "conversation_questions" where .*"status" in/);
    expect(where.params).toEqual(expect.arrayContaining(["item-1", USER, round2.id, "superseded", "expired", "cancelled"]));
  });

  it("a round-1 date_pick (no fallbackDay) still writes nothing", () => {
    expect(SAFE_DEFAULT_ACTIONS.date_pick(fake.db as never, question({ kind: "date_pick", rounds: 2 }))).toEqual([]);
  });

  it("skip keeps the day and says so", async () => {
    const plan = await answerQuestion(round2, { optionId: null, text: null, skip: true }, ctx);
    expect(plan.reply).toBe("Okay — I kept Mon 14 Dec without a time. Send *remind* to add it to your calendar.");
    const batch = fake.batches[0];
    expect(argsOf(batch[0], "set")?.[0]).toMatchObject({ status: "cancelled" });
    expect(batch[1].table).toBe(items);
  });

  it("an unusable last-round answer keeps the day too", async () => {
    const plan = await answerQuestion(round2, { optionId: null, text: "hmm" }, ctx);
    expect(plan.reply).toMatch(/^Okay — I kept Mon 14 Dec without a time/);
    expect(fake.batches[0][1].table).toBe(items);
  });

  it("keptDayReply is null for other questions", () => {
    expect(keptDayReply(question({ kind: "date_pick" }), TZ)).toBeNull();
    expect(keptDayReply(question(), TZ)).toBeNull();
  });
});

describe("link_note", () => {
  const q = question({
    kind: "link_note",
    options: [],
    context: { inboundMessageId: "inbound-1", itemId: "item-1", hint: "Instagram link" },
  });
  const understanding = {
    title: "Cafe in Goa",
    summary: "A cafe the user wants to visit.",
    topic: "travel",
    content_kind: "other",
    priority: "low",
    entities: [],
    action_items: [],
    suggested_reminders: [],
    date_questions: [],
  };

  it("adds the user's note, re-runs understand and replies with the updated Saved message", async () => {
    claimOk();
    fake.queue([{ sourceType: "instagram", sourceUrl: "https://instagram.com/p/x", title: "Instagram post", contentText: null }]);
    mocks.understand.mockResolvedValue(understanding);

    const plan = await answerQuestion(q, { optionId: null, text: " cafe to try in Goa " }, ctx);

    expect(mocks.understand).toHaveBeenCalledWith("", expect.objectContaining({ note: "cafe to try in Goa", hint: "Instagram link" }));
    const update = fake.ops.filter((o) => o.table === items).find((o) => o.kind === "update");
    expect(argsOf(update, "set")?.[0]).toMatchObject({ title: "Cafe in Goa", contentText: "Note: cafe to try in Goa" });
    expect(plan.reply).toBe("✅ Saved: *Cafe in Goa*\nA cafe the user wants to visit.\n🏷 travel · low");
    expect(plan.question).toBeNull();
  });

  it("an empty reply is treated like skip", async () => {
    expect(await answerQuestion(q, { optionId: null, text: "  " }, ctx)).toEqual({ reply: SKIP_REPLY });
  });
});

describe("helpers", () => {
  it("stripNote removes a note added by an earlier attempt", () => {
    expect(stripNote("Note: hi\n\nTitle: x", "hi")).toBe("Title: x");
    expect(stripNote("Note: hi", "hi")).toBe("");
    expect(stripNote("Title: x", "hi")).toBe("Title: x");
  });

  it("unreadableTapReply lists the options with numbers", () => {
    expect(unreadableTapReply(question())).toBe(
      "I couldn't read that tap — please reply with the number instead.\n1) Add reminder\n2) No thanks",
    );
  });
});

describe("voice_check", () => {
  const voiceCtx = {
    inboundMessageId: "inbound-1",
    itemId: "item-1",
    transcript: "pay the bill by the 5th",
    title: "Pay the bill",
    dateQuestions: [],
    suggestedReminders: [],
  };
  const confirm = question({
    kind: "voice_check",
    question: '🎙 I heard: "pay the bill by the 5th" — is that right?',
    options: [
      { id: "yes", label: "Looks right" },
      { id: "no", label: "I'll type it" },
    ],
    context: { ...voiceCtx, stage: "confirm" },
  });
  const retype = question({ kind: "voice_check", options: [], context: { ...voiceCtx, stage: "retype" } });
  const understood = {
    title: "Pay the electricity bill",
    summary: "Pay the electricity bill.",
    topic: "bills",
    content_kind: "task",
    priority: "high",
    entities: [],
    action_items: [],
    suggested_reminders: [],
    date_questions: [],
  };

  it("Looks right: keeps the transcript", async () => {
    claimOk();
    expect(await answerQuestion(confirm, { optionId: "yes", text: null }, ctx)).toEqual({ reply: VOICE_KEPT_REPLY, question: null });
  });

  it("Looks right: then offers the reminder the voice note had", async () => {
    claimOk();
    const reminder = { title: "Pay the bill", startAt: "2026-12-20T00:00:00+05:30", allDay: true };
    const q = question({ ...confirm, context: { ...voiceCtx, stage: "confirm", suggestedReminders: [reminder] } });
    const plan = await answerQuestion(q, { optionId: "yes", text: null }, ctx);
    expect(plan.reply).toBeNull();
    expect(plan.question?.kind).toBe("offer_reminder");
  });

  it("I'll type it: asks for the text, keeping the same item", async () => {
    claimOk();
    const plan = await answerQuestion(confirm, { optionId: "no", text: null }, ctx);
    expect(plan.reply).toBeNull();
    expect(plan.question).toMatchObject({ kind: "voice_check", options: [], context: { stage: "retype", itemId: "item-1" } });
  });

  it("the typed text re-runs the text pipeline and updates the same item", async () => {
    claimOk();
    mocks.analyzeText.mockResolvedValue({
      intent: "save_note",
      raw: { intent: "save_note", confidence: 0.9, alternative: "reminder" },
      understanding: understood,
    });

    const plan = await answerQuestion(retype, { optionId: null, text: " pay the electricity bill " }, ctx);

    // ONE call: intent + understanding together.
    expect(mocks.analyzeText).toHaveBeenCalledExactlyOnceWith(
      "pay the electricity bill",
      expect.objectContaining({ sourceLabel: expect.stringContaining("voice") }),
    );
    expect(mocks.understand).not.toHaveBeenCalled();
    const itemOps = fake.ops.filter((o) => o.table === items);
    expect(itemOps.map((o) => o.kind)).toEqual(["update"]); // never a second item
    const update = itemOps[0];
    expect(argsOf(update, "set")?.[0]).toMatchObject({ title: "Pay the electricity bill", contentText: "pay the electricity bill" });
    expect(renderSql(argsOf(update, "where")?.[0]).params).toEqual(["item-1", USER]);
    expect(plan.reply).toBe("✏️ Updated: *Pay the electricity bill*\nPay the electricity bill.\n🏷 bills · high");
    expect(plan.question).toBeNull();
  });

  it("at the daily AI limit the typed text still replaces the transcript, raw", async () => {
    claimOk();
    const { AiQuotaExhaustedError } = await import("@/lib/ai/rate-limit");
    const { AI_LIMIT_REPLY } = await import("@/lib/ingest/item");
    mocks.analyzeText.mockRejectedValue(new AiQuotaExhaustedError("fast"));

    const plan = await answerQuestion(retype, { optionId: null, text: "pay the electricity bill" }, ctx);

    expect(mocks.understand).not.toHaveBeenCalled();
    const update = fake.ops.find((o) => o.table === items && o.kind === "update");
    expect(argsOf(update, "set")?.[0]).toMatchObject({ contentText: "pay the electricity bill", summary: null, topic: null });
    expect(plan).toEqual({ reply: AI_LIMIT_REPLY });
  });

  it("typed text that is a question archives the voice item and handles the intent", async () => {
    claimOk();
    mocks.analyzeText.mockResolvedValue({
      intent: "question",
      raw: { intent: "question", confidence: 0.9, alternative: "save_note" },
      understanding: null,
    });
    const plan = await answerQuestion(retype, { optionId: null, text: "what is the wifi password?" }, ctx);
    expect(plan).toEqual({ reply: QUESTION_REPLY });
    const update = fake.ops.find((o) => o.table === items && o.kind === "update");
    expect(argsOf(update, "set")?.[0]).toEqual({ status: "archived" });
    expect(mocks.understand).not.toHaveBeenCalled();
  });

  it("after two unusable replies the transcript is kept", async () => {
    const plan = await answerQuestion(question({ ...confirm, rounds: 2 }), { optionId: null, text: "hmm" }, ctx);
    expect(plan).toEqual({ reply: ROUNDS_EXHAUSTED_REPLY.voice_check, question: null });
  });
});
