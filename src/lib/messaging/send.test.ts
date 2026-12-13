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
const env = vi.hoisted(() => ({
  CHANNEL: "whatsapp" as "whatsapp" | "telegram",
  ALLOWED_WA_IDS: ["919876543210"],
  ALLOWED_TELEGRAM_IDS: ["4242"],
  GRAPH_API_VERSION: "v23.0",
  WHATSAPP_PHONE_NUMBER_ID: "PHONE",
  WHATSAPP_TOKEN: "tok",
  TELEGRAM_BOT_TOKEN: "123:SECRET",
}));
vi.mock("@/lib/env", () => ({ env }));
vi.mock("@/lib/calendar/testing-warning", () => ({ queueTestingModeWarning: vi.fn() }));
vi.mock("@/lib/conversation/questions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/conversation/questions")>()),
  openQuestion: mocks.openQuestion,
  resolveQuestion: mocks.resolveQuestion,
  setQuestionMessageIds: mocks.setQuestionMessageIds,
}));
vi.stubGlobal("fetch", mocks.fetch);

const { askQuestion, prepareButtons, sendButtons, sendText } = await import("./send");
const { MAX_BUTTON_BODY_LENGTH } = await import("@/lib/channels/whatsapp/client");

const WA = "919876543210";
const USER = "user-1";
const Q_ID = "11111111-1111-4111-8111-111111111111";

let sentBodies: Record<string, unknown>[] = [];
let nextId = 0;

/** The recipient check: a user whose last message was `ago` ms ago. */
function recipient(agoMs = 60_000, externalId = WA, channel: "whatsapp" | "telegram" = "whatsapp") {
  fake.queue([{ id: USER, channel, externalId, lastInboundAt: new Date(Date.now() - agoMs) }]);
}

beforeEach(() => {
  fake.reset();
  sentBodies = [];
  nextId = 0;
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  env.CHANNEL = "whatsapp";
  mocks.fetch.mockReset().mockImplementation(async (url: string, init: { body: string }) => {
    sentBodies.push(JSON.parse(init.body));
    if (url.startsWith("https://api.telegram.org/")) {
      return new Response(JSON.stringify({ ok: true, result: { message_id: ++nextId, chat: { id: 4242 } } }), { status: 200 });
    }
    return new Response(JSON.stringify({ messages: [{ id: `wamid.OUT${++nextId}` }] }), { status: 200 });
  });
  for (const m of [mocks.openQuestion, mocks.resolveQuestion, mocks.setQuestionMessageIds]) m.mockReset();
});

describe("prepareButtons", () => {
  it("shortens titles to 20 chars at a word boundary", () => {
    expect(prepareButtons([{ id: "a", title: "Search my whole memory now" }])).toEqual([{ id: "a", title: "Search my whole" }]);
  });

  it("allows up to the channel's limit (Telegram: 8)", () => {
    const eight = Array.from({ length: 8 }, (_, i) => ({ id: `o${i}`, title: `Option ${i}` }));
    expect(prepareButtons(eight, 8)).toHaveLength(8);
    expect(() => prepareButtons([...eight, { id: "o9", title: "Nine" }], 8)).toThrow();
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
    const result = await sendButtons(USER, "Add it?", [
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
    const result = await sendButtons(USER, body, [{ id: "q:yes", title: "Yes" }]);
    expect(result.status).toBe("sent");
    expect(sentBodies.map((b) => b.type)).toEqual(["text", "interactive"]);
    const interactive = sentBodies[1].interactive as { body: { text: string } };
    expect(interactive.body.text.length).toBeLessThanOrEqual(MAX_BUTTON_BODY_LENGTH);
    expect(interactive.body.text.endsWith("Shall I?")).toBe(true);
  });

  it("refuses non-allowlisted recipients", async () => {
    recipient(60_000, "15550000000");
    await expect(sendButtons(USER, "x", [{ id: "q:a", title: "A" }])).rejects.toThrow(/allowlisted/);
  });

  it("never sends outside the 24h window: queues the text as a pending note", async () => {
    recipient(24 * 60 * 60 * 1000);
    fake.queue([{ id: "note-1" }]);
    const result = await sendButtons(USER, "Add it?", [{ id: "q:yes", title: "Yes" }]);
    expect(result).toEqual({ status: "queued", pendingNoteId: "note-1", reason: "reply_window_closed" });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});

const question = (options: { id: string; label: string }[]) => ({
  id: Q_ID,
  userId: USER,
  kind: "offer_reminder",
  question: "Add it?",
  options,
  context: {},
  status: "open",
  outboundMessageIds: [],
  rounds: 1,
  expiresAt: "",
  createdAt: "",
  resolvedAt: null,
});
const spec = { kind: "offer_reminder" as const, question: "Add it?", options: [], context: {} };


describe("askQuestion", () => {
  it("≤3 options → reply buttons; stores the sent message ids on the question", async () => {
    mocks.openQuestion.mockResolvedValue(question([{ id: "yes", label: "Add reminder" }, { id: "no", label: "No thanks" }]));
    recipient();
    const result = await askQuestion(USER, spec);
    expect(result).toEqual({ questionId: Q_ID, status: "sent", messageIds: ["wamid.OUT1"] });
    expect(sentBodies[0].type).toBe("interactive");
    expect(mocks.setQuestionMessageIds).toHaveBeenCalledWith(Q_ID, USER, ["wamid.OUT1"]);
  });

  it(">3 options → a numbered text list", async () => {
    mocks.openQuestion.mockResolvedValue(question(["A", "B", "C", "D"].map((l, i) => ({ id: `o${i}`, label: l }))));
    recipient();
    await askQuestion(USER, spec);
    expect(sentBodies[0]).toMatchObject({
      type: "text",
      text: { body: "Add it?\n1) A\n2) B\n3) C\n4) D\nReply with a number, or *skip*." },
    });
  });

  it("cancels the question if the 24h guard queues it instead of sending", async () => {
    mocks.openQuestion.mockResolvedValue(question([{ id: "yes", label: "Yes" }, { id: "no", label: "No" }]));
    recipient(24 * 60 * 60 * 1000);
    fake.queue([{ id: "note-1" }]);
    const result = await askQuestion(USER, spec);
    expect(result.status).toBe("cancelled");
    expect(mocks.resolveQuestion).toHaveBeenCalledWith(Q_ID, USER, "cancelled");
    expect(mocks.setQuestionMessageIds).not.toHaveBeenCalled();
  });

  it("cancels the question if sending fails, then rethrows", async () => {
    mocks.openQuestion.mockResolvedValue(question([{ id: "yes", label: "Yes" }, { id: "no", label: "No" }]));
    recipient();
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 131026, message: "x" } }), { status: 400 }));
    await expect(askQuestion(USER, spec)).rejects.toThrow(/WhatsApp API error/);
    expect(mocks.resolveQuestion).toHaveBeenCalledWith(Q_ID, USER, "cancelled");
  });
});

describe("Telegram (CHANNEL=telegram)", () => {
  const TG = "4242";

  it("has no 24h guard: sends even a day after the user's last message", async () => {
    env.CHANNEL = "telegram";
    recipient(3 * 24 * 60 * 60 * 1000, TG, "telegram");
    const result = await sendText(USER, "📅 Added: *Dentist*");
    expect(result).toEqual({ status: "sent", messageIds: ["4242:1"] });
    expect(sentBodies[0]).toEqual({
      chat_id: TG,
      text: "📅 Added: <b>Dentist</b>",
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    });
  });

  it("sends buttons as an inline keyboard, one per row, with compact callback_data; ids stored as '<chat>:<message>'", async () => {
    env.CHANNEL = "telegram";
    mocks.openQuestion.mockResolvedValue(question([{ id: "yes", label: "Add reminder" }, { id: "no", label: "No thanks" }]));
    recipient(60_000, TG, "telegram");
    const result = await askQuestion(USER, spec);
    expect(result.messageIds).toEqual(["4242:1"]);
    expect(sentBodies[0].reply_markup).toEqual({
      inline_keyboard: [
        [{ text: "Add reminder", callback_data: `${Q_ID.replace(/-/g, "")}:yes` }],
        [{ text: "No thanks", callback_data: `${Q_ID.replace(/-/g, "")}:no` }],
      ],
    });
    expect(mocks.setQuestionMessageIds).toHaveBeenCalledWith(Q_ID, USER, ["4242:1"]);
  });

  it("shows 4 options (Add all / 1 only / 2 only / No thanks) as 4 buttons, one per row", async () => {
    env.CHANNEL = "telegram";
    const labels = ["Add all", "1 only", "2 only", "No thanks"];
    mocks.openQuestion.mockResolvedValue(question(labels.map((label, i) => ({ id: ["yes", "r1", "r2", "no"][i], label }))));
    recipient(60_000, TG, "telegram");
    await askQuestion(USER, spec);
    const keyboard = (sentBodies[0].reply_markup as { inline_keyboard: { text: string }[][] }).inline_keyboard;
    expect(keyboard.map((row) => row.map((b) => b.text))).toEqual(labels.map((l) => [l]));
  });

  it("(WhatsApp) sendText can drop, not queue, a message only worth sending now", async () => {
    recipient(24 * 60 * 60 * 1000);
    expect(await sendText(USER, "⏳ busy", { queueIfClosed: false })).toEqual({ status: "dropped", reason: "reply_window_closed" });
    expect(fake.ops.some((o) => o.kind === "insert")).toBe(false);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("refuses a user from the other channel, and Telegram ids not on ALLOWED_TELEGRAM_IDS", async () => {
    env.CHANNEL = "telegram";
    recipient(60_000, WA, "whatsapp");
    await expect(sendText(USER, "hi")).rejects.toThrow(/CHANNEL is telegram/);
    recipient(60_000, "999", "telegram");
    await expect(sendText(USER, "hi")).rejects.toThrow(/allowlisted/);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});
