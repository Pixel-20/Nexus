import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb } from "@/test/fake-db";

const fake = createFakeDb();
const mocks = vi.hoisted(() => ({
  openQuestion: vi.fn(),
  resolveQuestion: vi.fn(),
  setQuestionMessageIds: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({ getDb: () => fake.db }));
vi.mock("@/lib/env", () => ({
  env: { ALLOWED_WA_IDS: ["919876543210"], GRAPH_API_VERSION: "v23.0", WHATSAPP_PHONE_NUMBER_ID: "PHONE", WHATSAPP_TOKEN: "tok" },
}));
vi.mock("@/lib/calendar/testing-warning", () => ({ queueTestingModeWarning: vi.fn() }));
vi.mock("@/lib/conversation/questions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/conversation/questions")>()),
  openQuestion: mocks.openQuestion,
  resolveQuestion: mocks.resolveQuestion,
  setQuestionMessageIds: mocks.setQuestionMessageIds,
}));
vi.stubGlobal("fetch", mocks.fetch);

const { askQuestion, MAX_BUTTON_BODY_LENGTH, prepareButtons, sendButtons } = await import("./client");

const WA = "919876543210";
const USER = "user-1";
const Q_ID = "11111111-1111-4111-8111-111111111111";

let sentBodies: Record<string, unknown>[] = [];
let nextId = 0;

/** The recipient check: a user whose last message was `ago` ms ago. */
function recipient(agoMs = 60_000) {
  fake.queue([{ id: USER, lastInboundAt: new Date(Date.now() - agoMs) }]);
}

beforeEach(() => {
  fake.reset();
  sentBodies = [];
  nextId = 0;
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  mocks.fetch.mockReset().mockImplementation(async (_url: string, init: { body: string }) => {
    sentBodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ messages: [{ id: `wamid.OUT${++nextId}` }] }), { status: 200 });
  });
  for (const m of [mocks.openQuestion, mocks.resolveQuestion, mocks.setQuestionMessageIds]) m.mockReset();
});

describe("prepareButtons", () => {
  it("shortens titles to 20 chars at a word boundary", () => {
    expect(prepareButtons([{ id: "a", title: "Search my whole memory now" }])).toEqual([{ id: "a", title: "Search my whole" }]);
  });

  it("allows 1 to 3 buttons with unique titles", () => {
    expect(() => prepareButtons([])).toThrow();
    const four = ["a", "b", "c", "d"].map((id) => ({ id, title: id }));
    expect(() => prepareButtons(four)).toThrow();
    expect(() => prepareButtons([{ id: "a", title: "Same" }, { id: "b", title: "Same" }])).toThrow();
    expect(() => prepareButtons([{ id: "x".repeat(257), title: "t" }])).toThrow();
  });
});

describe("sendButtons", () => {
  it("sends Meta's interactive reply-button payload and returns the message id", async () => {
    recipient();
    const result = await sendButtons(WA, "Add it?", [
      { id: `${Q_ID}:yes`, title: "Add reminder" },
      { id: `${Q_ID}:no`, title: "No thanks" },
    ]);
    expect(result).toEqual({ status: "sent", messageIds: ["wamid.OUT1"] });
    expect(sentBodies).toEqual([
      {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: WA,
        type: "interactive",
        interactive: {
          type: "button",
          body: { text: "Add it?" },
          action: {
            buttons: [
              { type: "reply", reply: { id: `${Q_ID}:yes`, title: "Add reminder" } },
              { type: "reply", reply: { id: `${Q_ID}:no`, title: "No thanks" } },
            ],
          },
        },
      },
    ]);
  });

  it("sends the start of a long body as text and the last part (≤1024) with the buttons", async () => {
    recipient();
    const body = `${"word ".repeat(300).trim()}\n\nShall I?`;
    const result = await sendButtons(WA, body, [{ id: "q:yes", title: "Yes" }]);
    expect(result.status).toBe("sent");
    expect(sentBodies.map((b) => b.type)).toEqual(["text", "interactive"]);
    const interactive = sentBodies[1].interactive as { body: { text: string } };
    expect(interactive.body.text.length).toBeLessThanOrEqual(MAX_BUTTON_BODY_LENGTH);
    expect(interactive.body.text.endsWith("Shall I?")).toBe(true);
  });

  it("refuses non-allowlisted recipients", async () => {
    await expect(sendButtons("15550000000", "x", [{ id: "q:a", title: "A" }])).rejects.toThrow(/allowlisted/);
  });

  it("never sends outside the 24h window: queues the text as a pending note", async () => {
    recipient(24 * 60 * 60 * 1000);
    fake.queue([{ id: "note-1" }]);
    const result = await sendButtons(WA, "Add it?", [{ id: "q:yes", title: "Yes" }]);
    expect(result).toEqual({ status: "queued", pendingNoteId: "note-1", reason: "reply_window_closed" });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});

describe("askQuestion", () => {
  const question = (options: { id: string; label: string }[]) => ({
    id: Q_ID,
    userId: USER,
    kind: "offer_reminder",
    question: "Add it?",
    options,
    context: {},
    status: "open",
    waMessageIds: [],
    rounds: 1,
    expiresAt: "",
    createdAt: "",
    resolvedAt: null,
  });
  const spec = { kind: "offer_reminder" as const, question: "Add it?", options: [], context: {} };

  it("≤3 options → reply buttons; stores the sent message ids on the question", async () => {
    mocks.openQuestion.mockResolvedValue(question([{ id: "yes", label: "Add reminder" }, { id: "no", label: "No thanks" }]));
    recipient();
    const result = await askQuestion(USER, WA, spec);
    expect(result).toEqual({ questionId: Q_ID, status: "sent", messageIds: ["wamid.OUT1"] });
    expect(sentBodies[0].type).toBe("interactive");
    expect(mocks.setQuestionMessageIds).toHaveBeenCalledWith(Q_ID, USER, ["wamid.OUT1"]);
  });

  it(">3 options → a numbered text list", async () => {
    mocks.openQuestion.mockResolvedValue(question(["A", "B", "C", "D"].map((l, i) => ({ id: `o${i}`, label: l }))));
    recipient();
    await askQuestion(USER, WA, spec);
    expect(sentBodies[0]).toMatchObject({
      type: "text",
      text: { body: "Add it?\n1) A\n2) B\n3) C\n4) D\nReply with a number, or *skip*." },
    });
  });

  it("cancels the question if the 24h guard queues it instead of sending", async () => {
    mocks.openQuestion.mockResolvedValue(question([{ id: "yes", label: "Yes" }, { id: "no", label: "No" }]));
    recipient(24 * 60 * 60 * 1000);
    fake.queue([{ id: "note-1" }]);
    const result = await askQuestion(USER, WA, spec);
    expect(result.status).toBe("cancelled");
    expect(mocks.resolveQuestion).toHaveBeenCalledWith(Q_ID, USER, "cancelled");
    expect(mocks.setQuestionMessageIds).not.toHaveBeenCalled();
  });

  it("cancels the question if sending fails, then rethrows", async () => {
    mocks.openQuestion.mockResolvedValue(question([{ id: "yes", label: "Yes" }, { id: "no", label: "No" }]));
    recipient();
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 131026, message: "x" } }), { status: 400 }));
    await expect(askQuestion(USER, WA, spec)).rejects.toThrow(/WhatsApp API error/);
    expect(mocks.resolveQuestion).toHaveBeenCalledWith(Q_ID, USER, "cancelled");
  });
});
