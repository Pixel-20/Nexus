import { beforeEach, describe, expect, it, vi } from "vitest";
import { items } from "@/lib/db/schema";
import { argsOf, createFakeDb } from "@/test/fake-db";

const fake = createFakeDb();
const { generateContent } = vi.hoisted(() => ({ generateContent: vi.fn() }));

vi.mock("@google/genai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@google/genai")>()),
  GoogleGenAI: class {
    models = { generateContent };
  },
}));
vi.mock("@/lib/db/client", () => ({ getDb: () => fake.db }));
// The shared limiter is tested in rate-limit.test.ts; here every call gets a slot.
vi.mock("@/lib/ai/rate-limit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/rate-limit")>()),
  withAiSlot: (_model: string, call: () => Promise<unknown>) => call(),
}));
vi.mock("@/lib/env", () => ({ env: { GEMINI_API_KEY: "k", MODEL_FAST: "fast", DEFAULT_TIMEZONE: "Asia/Kolkata" } }));

const { acceptDateAnswer, resolveFreeTextAnswer } = await import("./resolve");
const { answerQuestion, NOT_UNDERSTOOD_REPLY, ROUNDS_EXHAUSTED_REPLY } = await import("./answer");
const { matchAnswer } = await import("./match");
type Question = import("./match").Question;

const USER = "00000000-0000-4000-8000-000000000001";
const NOW = new Date("2026-12-13T10:00:00Z"); // Sun 13 Dec 2026, 15:30 IST
const TZ = "Asia/Kolkata";

function reply(json: unknown) {
  return {
    text: JSON.stringify(json),
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
    candidates: [{ finishReason: "STOP" }],
  };
}
const dateReply = (startAt: string | null, allDay = true, relation = "answer") => reply({ relation, startAt, allDay });

function datePick(rounds = 1): Question {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    userId: USER,
    kind: "date_pick",
    question: "Which month is the 5th in?\nTap an option or type a date (e.g. 'June' or '20 Jan').",
    options: [
      { id: "d1", label: "Tue 5 Jan" },
      { id: "d2", label: "Fri 5 Feb" },
    ],
    context: {
      inboundMessageId: "inbound-1",
      itemId: "item-1",
      title: "Submit form",
      originalText: "submit form by the 5th",
      candidates: {
        d1: { startAt: "2027-01-05T00:00:00+05:30", allDay: true },
        d2: { startAt: "2027-02-05T00:00:00+05:30", allDay: true },
      },
    },
    status: "open",
    outboundMessageIds: ["wamid.Q"],
    rounds,
    expiresAt: "2026-12-13T12:00:00.000Z",
    createdAt: "2026-12-13T10:00:00.000Z",
    resolvedAt: null,
  };
}

/** What process-message does for a reply matchAnswer can't match: one resolve call, then answerQuestion. */
async function typeReply(q: Question, text: string) {
  expect(matchAnswer(q, { text })).toEqual({ type: "unknown" });
  const resolved = await resolveFreeTextAnswer(q, text, { now: NOW, timezone: TZ });
  if (resolved.relation === "new_message") return { resolved, plan: null };
  const plan = await answerQuestion(
    q,
    { optionId: resolved.optionId, text: resolved.text, date: resolved.date },
    { userId: USER, inboundMessageId: "inbound-2", timezone: TZ, now: NOW },
  );
  return { resolved, plan };
}

const claimOk = () => fake.queue([{ ...datePick(), status: "answered", expiresAt: NOW, createdAt: NOW }]);
const itemUpdate = () => fake.ops.find((o) => o.table === items && o.kind === "update");

beforeEach(() => {
  fake.reset();
  generateContent.mockReset();
  vi.restoreAllMocks();
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("typed dates for date_pick", () => {
  it('"June" after "submit form by the 5th" → 5 Jun next year, used like a picked option', async () => {
    generateContent.mockResolvedValueOnce(dateReply("2027-06-05T00:00:00+05:30"));
    claimOk();

    const { plan } = await typeReply(datePick(), "June");

    // Exactly one model call, which sees the original message, the question and the reply — all fenced.
    expect(generateContent).toHaveBeenCalledTimes(1);
    const call = generateContent.mock.calls[0][0];
    const user = call.contents[0].parts[0].text as string;
    expect(user).toContain("<original_message>\nsubmit form by the 5th\n</original_message>");
    expect(user).toContain("<reply>\nJune\n</reply>");
    expect(user).toContain("<question>");
    expect(call.config.systemInstruction).toContain("Sun 13 Dec 2026");

    expect(argsOf(itemUpdate(), "set")?.[0]).toEqual({
      suggestedReminders: [{ title: "Submit form", startAt: "2027-06-05T00:00:00+05:30", allDay: true }],
    });
    expect(plan).toMatchObject({
      reply: null,
      question: { kind: "offer_reminder", question: "📅 Got it: Sat 5 Jun. Add it to your Google Calendar?" },
    });
  });

  it('"5 june 2027" → the same date', async () => {
    generateContent.mockResolvedValueOnce(dateReply("2027-06-05T00:00:00+05:30"));
    claimOk();
    const { resolved, plan } = await typeReply(datePick(), "5 june 2027");
    expect(resolved).toMatchObject({ relation: "answer", date: { startAt: "2027-06-05T00:00:00+05:30", allDay: true } });
    expect(plan?.question?.kind).toBe("offer_reminder");
  });

  it('"next month" → the 5th of next month', async () => {
    generateContent.mockResolvedValueOnce(dateReply("2027-01-05T00:00:00+05:30"));
    claimOk();
    const { plan } = await typeReply(datePick(), "next month");
    expect(argsOf(itemUpdate(), "set")?.[0]).toMatchObject({ suggestedReminders: [{ startAt: "2027-01-05T00:00:00+05:30" }] });
    expect(plan?.question?.question).toBe("📅 Got it: Tue 5 Jan. Add it to your Google Calendar?");
  });

  it("a date with a time is kept as a timed reminder", async () => {
    generateContent.mockResolvedValueOnce(dateReply("2027-01-20T20:00:00+05:30", false));
    claimOk();
    const { plan } = await typeReply(datePick(), "20 Jan 8pm");
    expect(plan?.question?.question).toBe("📅 Got it: Wed 20 Jan, 8:00 PM. Add it to your Google Calendar?");
  });

  it("a past date → asks again (round 2), nothing saved", async () => {
    generateContent.mockResolvedValueOnce(dateReply("2026-12-05T00:00:00+05:30"));
    fake.queue([{ ...datePick(), status: "superseded", expiresAt: NOW, createdAt: NOW }]);

    const { resolved, plan } = await typeReply(datePick(), "the 5th of this month");

    expect(resolved).toMatchObject({ relation: "answer", date: null });
    expect(plan?.reply).toBe(NOT_UNDERSTOOD_REPLY);
    expect(plan?.question).toMatchObject({ kind: "date_pick", rounds: 2, question: datePick().question });
    expect(itemUpdate()).toBeUndefined();
  });

  it("gibberish → round 2 → then the safe default (no date)", async () => {
    generateContent.mockResolvedValueOnce(dateReply(null)).mockResolvedValueOnce(dateReply(null));
    fake.queue([{ ...datePick(), status: "superseded", expiresAt: NOW, createdAt: NOW }]);

    const first = await typeReply(datePick(1), "asdfgh qwerty");
    expect(first.plan?.reply).toBe(NOT_UNDERSTOOD_REPLY);
    expect(first.plan?.question?.rounds).toBe(2);

    const second = await typeReply(datePick(2), "zzz");
    expect(second.plan).toEqual({ reply: ROUNDS_EXHAUSTED_REPLY.date_pick, question: null });
    expect(itemUpdate()).toBeUndefined();
    // The safe default closed it as cancelled.
    expect(argsOf(fake.batches.at(-1)?.[0], "set")?.[0]).toMatchObject({ status: "cancelled" });
  });

  it("a reply that isn't about the date is a new message (nothing lost)", async () => {
    generateContent.mockResolvedValueOnce(dateReply(null, true, "new_message"));
    const { resolved, plan } = await typeReply(datePick(), "https://example.com/recipe");
    expect(resolved).toEqual({ relation: "new_message" });
    expect(plan).toBeNull();
  });

  it("falls back to the item title for questions stored without originalText", async () => {
    generateContent.mockResolvedValueOnce(dateReply(null));
    const q = datePick();
    delete (q.context as { originalText?: string }).originalText;
    await resolveFreeTextAnswer(q, "June", { now: NOW, timezone: TZ });
    expect(generateContent.mock.calls[0][0].contents[0].parts[0].text).toContain("<original_message>\nSubmit form\n</original_message>");
  });
});

describe("acceptDateAnswer", () => {
  it("accepts future dates less than 2 years away", () => {
    expect(acceptDateAnswer({ startAt: "2027-06-05T00:00:00+05:30", allDay: true }, NOW, TZ)).toEqual({
      startAt: "2027-06-05T00:00:00+05:30",
      allDay: true,
    });
    expect(acceptDateAnswer({ startAt: "2028-12-13T09:59:00Z", allDay: false }, NOW, TZ)).not.toBeNull();
    // Later today is still the future for an all-day date.
    expect(acceptDateAnswer({ startAt: "2026-12-13T00:00:00+05:30", allDay: true }, NOW, TZ)).not.toBeNull();
  });

  it("rejects null, invalid, offset-less, past and ≥2-years-away dates", () => {
    for (const startAt of [
      null,
      "June",
      "2027-06-05",
      "2027-06-05T00:00:00", // no offset
      "2026-12-12T00:00:00+05:30", // yesterday
      "2028-12-13T10:00:00Z", // exactly 2 years
      "2030-01-01T00:00:00+05:30",
    ]) {
      expect(acceptDateAnswer({ startAt, allDay: true }, NOW, TZ)).toBeNull();
    }
    expect(acceptDateAnswer({ startAt: "2026-12-13T09:00:00Z", allDay: false }, NOW, TZ)).toBeNull(); // an hour ago
  });
});

describe("other kinds use the same one-call fallback", () => {
  it("link_note: the free-text reply becomes the note", async () => {
    generateContent.mockResolvedValueOnce(reply({ relation: "answer", optionId: null, freeText: "cafe to try in Goa" }));
    const q: Question = { ...datePick(), kind: "link_note", options: [], question: "What should I remember about this link?", context: { itemId: "item-1" } };
    expect(matchAnswer(q, { text: "it's a cafe to try in Goa" })).toEqual({ type: "unknown" });
    const resolved = await resolveFreeTextAnswer(q, "it's a cafe to try in Goa", { now: NOW, timezone: TZ });
    expect(resolved).toEqual({ relation: "answer", optionId: null, text: "cafe to try in Goa", date: null });
    expect(generateContent).toHaveBeenCalledTimes(1);
  });

  it("an option said in other words maps to the option (validated against the question)", async () => {
    generateContent.mockResolvedValueOnce(reply({ relation: "answer", optionId: "yes", freeText: null }));
    const q: Question = {
      ...datePick(),
      kind: "offer_reminder",
      options: [
        { id: "yes", label: "Add reminder" },
        { id: "no", label: "No thanks" },
      ],
    };
    expect(await resolveFreeTextAnswer(q, "go ahead and add it", { now: NOW, timezone: TZ })).toEqual({
      relation: "answer",
      optionId: "yes",
      text: "go ahead and add it",
      date: null,
    });
  });
});
