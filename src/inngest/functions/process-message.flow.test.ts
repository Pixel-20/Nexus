import { ApiError } from "@google/genai";
import { RetryAfterError } from "inngest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb } from "@/test/fake-db";

/**
 * process-message end to end with the REAL analysis code (analyzeText,
 * analyzeVoiceNote, readImage, resolveFreeTextAnswer, generateJson and the
 * shared limiter): only Gemini's client, the DB and the channel are fakes.
 * Counts the model calls each kind of message costs, checks that taps,
 * numbers, yes/no and skip never call the model, and the "⏳ busy" notice.
 */

const fake = createFakeDb();
const m = vi.hoisted(() => ({
  generateContent: vi.fn(),
  execute: vi.fn(),
  saveItem: vi.fn(),
  sendText: vi.fn(),
  askQuestion: vi.fn(),
  downloadMedia: vi.fn(),
  sendTyping: vi.fn(),
  findTargetQuestion: vi.fn(),
  answerQuestion: vi.fn(),
}));

vi.mock("@google/genai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@google/genai")>()),
  GoogleGenAI: class {
    models = { generateContent: m.generateContent };
  },
}));
vi.mock("@/lib/env", () => ({
  env: { GEMINI_API_KEY: "k", MODEL_FAST: "fast", GEMINI_RPM: 12, GEMINI_RPD: 450, DEFAULT_TIMEZONE: "Asia/Kolkata" },
}));
// The limiter's slot statement goes to execute(); everything else to the recording fake.
vi.mock("@/lib/db/client", () => ({ getDb: () => ({ ...fake.db, execute: m.execute }) }));
vi.mock("@/lib/ingest/save", () => ({ saveItem: m.saveItem }));
vi.mock("@/lib/channels", () => ({
  getChannel: () => ({
    name: "telegram",
    label: "Telegram",
    replyWindow: "none",
    maxButtons: 8,
    downloadMedia: m.downloadMedia,
    sendTyping: m.sendTyping,
  }),
}));
vi.mock("@/lib/conversation/answer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/conversation/answer")>()),
  findTargetQuestion: m.findTargetQuestion,
  answerQuestion: m.answerQuestion,
}));
vi.mock("@/lib/messaging/send", () => ({
  sendText: m.sendText,
  askQuestion: m.askQuestion,
  claimPendingNotes: async () => [],
  appendPendingNotes: async (_userId: string, text: string) => text,
}));

const { processMessage, NO_OPEN_QUESTION_REPLY } = await import("./process-message");
const { inboundMessageSchema, toInboundEvent } = await import("@/lib/channels/whatsapp/types");
const { invalidNumberReply } = await import("@/lib/conversation/answer");
const { waitNoticeText } = await import("@/lib/messaging/wait-notice");
type Question = import("@/lib/conversation/match").Question;

const USER_ID = "00000000-0000-4000-8000-000000000001";
const INBOUND_ID = "00000000-0000-4000-8000-000000000002";
const NOW = new Date("2026-12-13T10:00:00+05:30"); // Sun 13 Dec 2026

type Handler = (ctx: { event: unknown; step: unknown; attempt: number }) => Promise<unknown>;
const handler = (processMessage as unknown as { fn: Handler }).fn;

const step = {
  run: async (_id: string, fn: () => Promise<unknown>) => {
    const value = await fn();
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  },
  sendEvent: vi.fn(),
};

// ---------- Gemini's answers, by the schema asked for ----------

const UNDERSTANDING = {
  title: "Research proposal and movies",
  summary: "Submit the major project research proposal on the 15th and go to the movies on the 18th.",
  topic: "plans",
  content_kind: "task",
  priority: "high",
  entities: [],
  action_items: ["Submit the research proposal"],
  suggested_reminders: [
    { title: "Submit research proposal", startAt: "2026-12-15T00:00:00+05:30", allDay: true },
    { title: "Movies", startAt: "2026-12-18T00:00:00+05:30", allDay: true },
  ],
  date_questions: [],
};
let textIntent = "save_note";

function answerFor(schema: { properties: Record<string, unknown> }): unknown {
  const p = schema.properties;
  if (p.transcript) {
    return {
      transcript: "Submit the proposal on the 15th and movies on the 18th",
      language: "en",
      english_translation: null,
      clarity: "clear",
      intent: "save_note",
      confidence: 0.9,
      alternative: "reminder",
      ...UNDERSTANDING,
    };
  }
  if (p.intent) return { intent: textIntent, confidence: 0.9, alternative: "question", ...UNDERSTANDING };
  if (p.ocr_text) return { ocr_text: "", description: "A poster.", ...UNDERSTANDING };
  if (p.relation && p.startAt) return { relation: "answer", startAt: "2027-06-05T00:00:00+05:30", allDay: true };
  if (p.relation) return { relation: "answer", optionId: null, freeText: "x" };
  return UNDERSTANDING;
}

const modelCalls = () => m.generateContent.mock.calls.length;
const slotFree = { rows: [{ day_used: 0, minute_count: 1 }] };
const minuteFull = { rows: [{ day_used: 3, minute_count: null }] };

// ---------- messages ----------

/**
 * Runs the handler for one WhatsApp message (stored the way ingestEvent stores it).
 * `then` queues DB results for the queries after loading (e.g. the notice claim).
 */
function run(message: Record<string, unknown>, opts: { attempt?: number; then?: unknown[] } = {}) {
  const original = inboundMessageSchema.parse({ id: "wamid.1", from: "919800000000", timestamp: "1", ...message });
  fake.queue([{ raw: { event: toInboundEvent(original, null), original }, externalMessageId: "wamid.1" }], [{ timezone: "Asia/Kolkata" }]);
  fake.queue(...(opts.then ?? []));
  return handler({ event: { data: { inboundMessageId: INBOUND_ID, userId: USER_ID } }, step, attempt: opts.attempt ?? 0 });
}
const text = (body: string, opts?: Parameters<typeof run>[1]) => run({ type: "text", text: { body } }, opts);

function question(overrides: Partial<Question> = {}): Question {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    userId: USER_ID,
    kind: "date_pick",
    question: "Which 5th?",
    options: [
      { id: "d1", label: "Tue 5 Jan" },
      { id: "d2", label: "Fri 5 Feb" },
    ],
    context: { inboundMessageId: "in-0", itemId: "item-1", title: "Exam", originalText: "exam on the 5th", candidates: {} },
    status: "open",
    outboundMessageIds: ["wamid.Q"],
    rounds: 1,
    expiresAt: "2026-12-13T06:00:00.000Z",
    createdAt: "2026-12-13T04:00:00.000Z",
    resolvedAt: null,
    ...overrides,
  };
}
const openQuestion = (q: Question = question()) => m.findTargetQuestion.mockResolvedValue({ question: q, via: "open" });

/** The "[process-message] done" log line's fields. */
function doneLog(): Record<string, unknown> | undefined {
  const call = vi.mocked(console.info).mock.calls.find((c) => c[0] === "[process-message] done");
  return call?.[1] as Record<string, unknown> | undefined;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  fake.reset();
  textIntent = "save_note";
  Object.values(m).forEach((fn) => fn.mockReset());
  m.generateContent.mockImplementation(async (req: { config: { responseJsonSchema: { properties: Record<string, unknown> } } }) => ({
    text: JSON.stringify(answerFor(req.config.responseJsonSchema)),
    usageMetadata: {},
    candidates: [{ finishReason: "STOP" }],
  }));
  m.execute.mockResolvedValue(slotFree);
  m.saveItem.mockResolvedValue({ itemId: "item-1" });
  m.sendText.mockResolvedValue({ status: "sent", messageIds: ["out-1"] });
  m.askQuestion.mockResolvedValue({ questionId: "q", status: "sent", messageIds: ["out-2"] });
  m.findTargetQuestion.mockResolvedValue(null);
  m.answerQuestion.mockResolvedValue({ reply: "ok" });
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("model calls per message", () => {
  it("a typed note: 1 call (intent + understanding), then the dates are offered", async () => {
    await text("submit major project research proposal on 15th dec, movies on 18th");
    expect(modelCalls()).toBe(1);
    expect(doneLog()).toMatchObject({ inboundMessageId: INBOUND_ID, type: "text", route: "new_message", aiCalls: 1 });
    expect(m.saveItem).toHaveBeenCalledOnce();
    expect(m.saveItem.mock.calls[0][2].suggestedReminders.map((r: { title: string }) => r.title)).toEqual([
      "Submit research proposal",
      "Movies",
    ]);
    expect(m.askQuestion.mock.calls[0][1].question).toBe(
      "📅 Found 2 dates:\n1) Submit research proposal — Tue 15 Dec\n2) Movies — Fri 18 Dec\nAdd to your calendar?",
    );
  });

  it("a voice note: 1 call (transcript + clarity + intent + understanding)", async () => {
    m.downloadMedia.mockResolvedValue({ data: Buffer.from("ogg"), mimeType: "audio/ogg", fileSize: 3 });
    await run({ type: "audio", audio: { id: "media-1", mime_type: "audio/ogg; codecs=opus", voice: true } });
    expect(modelCalls()).toBe(1);
    expect(doneLog()).toMatchObject({ type: "voice", aiCalls: 1 });
    expect(m.saveItem.mock.calls[0][2]).toMatchObject({ sourceType: "voice" });
    expect(m.sendText.mock.calls[0][1]).toMatch(/^🎙 Heard: "Submit the proposal/);
  });

  it("a question: 1 call, and its understanding is not used (nothing saved)", async () => {
    textIntent = "question";
    await text("what was the name of that cafe?");
    expect(modelCalls()).toBe(1);
    expect(m.saveItem).not.toHaveBeenCalled();
  });

  it("an image: 1 call", async () => {
    m.downloadMedia.mockResolvedValue({ data: Buffer.from("jpg"), mimeType: "image/jpeg", fileSize: 3 });
    await run({ type: "image", image: { id: "media-2", mime_type: "image/jpeg" } });
    expect(modelCalls()).toBe(1);
    expect(doneLog()).toMatchObject({ type: "image", aiCalls: 1 });
  });

  it("a greeting: 0 calls (shortcut)", async () => {
    await text("thanks!");
    expect(modelCalls()).toBe(0);
    expect(doneLog()).toMatchObject({ aiCalls: 0 });
  });

  it("a typed date for a date question: exactly 1 small call", async () => {
    openQuestion();
    await text("June");
    expect(modelCalls()).toBe(1);
    expect(m.answerQuestion.mock.calls[0][1]).toMatchObject({ date: { startAt: "2027-06-05T00:00:00+05:30", allDay: true } });
  });
});

describe("never a model call for taps, numbers, yes/no or skip", () => {
  const offer = question({
    kind: "offer_reminder",
    options: [
      { id: "yes", label: "Add all" },
      { id: "r1", label: "1 only" },
      { id: "r2", label: "2 only" },
      { id: "no", label: "No thanks" },
    ],
    context: { inboundMessageId: "in-0", itemId: "item-1", reminders: UNDERSTANDING.suggested_reminders },
  });

  it("a button tap", async () => {
    m.findTargetQuestion.mockResolvedValue({ question: offer, via: "button" });
    await run({
      type: "interactive",
      context: { from: "919800000000", id: "wamid.Q" },
      interactive: { type: "button_reply", button_reply: { id: `${offer.id}:yes`, title: "Add all" } },
    });
    expect(m.answerQuestion.mock.calls[0][1]).toEqual({ optionId: "yes", text: null });
    expect(modelCalls()).toBe(0);
  });

  it("a number", async () => {
    openQuestion(offer);
    await text("2");
    expect(m.answerQuestion.mock.calls[0][1]).toEqual({ optionId: "r1", text: null });
    expect(modelCalls()).toBe(0);
  });

  it("yes / no on a yes-no question, and skip", async () => {
    for (const [reply, expected] of [
      ["yes", { optionId: "yes", text: null }],
      ["no", { optionId: "no", text: null }],
      ["skip", { optionId: null, text: null, skip: true }],
    ] as const) {
      m.answerQuestion.mockClear();
      openQuestion(offer);
      await text(reply);
      expect(m.answerQuestion.mock.calls[0][1]).toEqual(expected);
    }
    expect(modelCalls()).toBe(0);
  });

  it("yes on a date question asks for the number; no declines (safe default)", async () => {
    openQuestion();
    await text("yes");
    expect(m.sendText).toHaveBeenCalledWith(USER_ID, invalidNumberReply(2));
    expect(m.answerQuestion).not.toHaveBeenCalled();

    openQuestion();
    await text("no");
    expect(m.answerQuestion.mock.calls[0][1]).toEqual({ optionId: null, text: null, skip: true });
    expect(modelCalls()).toBe(0);
  });

  it("a number or yes/no with no question open: a fixed reply, nothing saved", async () => {
    for (const t of ["2", "yes", "skip"]) await text(t);
    expect(modelCalls()).toBe(0);
    expect(m.saveItem).not.toHaveBeenCalled();
    expect(m.sendText.mock.calls.map((c) => c[1])).toEqual([NO_OPEN_QUESTION_REPLY, NO_OPEN_QUESTION_REPLY, NO_OPEN_QUESTION_REPLY]);
  });
});

describe("rate-limit waits: one '⏳ busy' notice per message", () => {
  const note = (opts?: Parameters<typeof run>[1]) => text("submit major project research proposal on 15th dec, movies on 18th", opts);
  const notices = () => m.sendText.mock.calls.filter((c) => typeof c[1] === "string" && c[1].startsWith("⏳ I'm a bit busy"));

  it("sends the notice once across retries, shows typing again on each retry, then replies", async () => {
    // Attempt 0: the minute is full → the notice is claimed and sent; the step is retried later.
    m.execute.mockResolvedValue(minuteFull);
    await expect(note({ attempt: 0, then: [[{ id: INBOUND_ID }]] })).rejects.toBeInstanceOf(RetryAfterError);
    expect(notices()).toHaveLength(1);
    expect(notices()[0][2]).toEqual({ queueIfClosed: false }); // never queued as a pending note
    expect(m.sendTyping).not.toHaveBeenCalled();
    expect(modelCalls()).toBe(0); // the notice is no AI call

    // Attempt 1: still full. The message is already notified (claim → no row): no second notice. Typing again.
    vi.setSystemTime(new Date(NOW.getTime() + 35_000));
    await expect(note({ attempt: 1, then: [[]] })).rejects.toBeInstanceOf(RetryAfterError);
    expect(notices()).toHaveLength(1);
    expect(m.sendTyping).toHaveBeenCalledExactlyOnceWith("919800000000");

    // Attempt 2: a slot is free → one call, the reply goes out, still one notice.
    m.execute.mockResolvedValue(slotFree);
    await note({ attempt: 2 });
    expect(modelCalls()).toBe(1);
    expect(m.sendTyping).toHaveBeenCalledTimes(2);
    expect(notices()).toHaveLength(1);
    expect(m.sendText.mock.calls.at(-1)?.[1]).toMatch(/^✅ Saved/);
  });

  it("a Gemini 429 tells the user the wait Gemini asked for", async () => {
    const body = JSON.stringify({
      error: { code: 429, status: "RESOURCE_EXHAUSTED", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "20s" }] },
    });
    m.generateContent.mockRejectedValueOnce(new ApiError({ message: body, status: 429 }));
    vi.spyOn(Math, "random").mockReturnValue(0); // jitter: 1 s
    await expect(note({ then: [[{ id: INBOUND_ID }]] })).rejects.toBeInstanceOf(RetryAfterError);
    expect(notices().map((c) => c[1])).toEqual([waitNoticeText(21)]);
  });

  it("no notice when the user already got one this minute (the claim finds a recent notice)", async () => {
    m.execute.mockResolvedValue(minuteFull);
    await expect(note({ then: [[]] })).rejects.toBeInstanceOf(RetryAfterError);
    expect(m.sendText).not.toHaveBeenCalled();
  });
});
