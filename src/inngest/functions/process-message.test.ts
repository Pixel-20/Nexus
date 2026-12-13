import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb } from "@/test/fake-db";

/**
 * process-message when the daily AI limit is used up: the message is saved
 * raw (no AI fields) and the user is told. The handler runs with a fake
 * `step` (run = call + JSON round trip, like a memoized step result).
 */

const fake = createFakeDb();
const m = vi.hoisted(() => ({
  analyzeText: vi.fn(),
  understand: vi.fn(),
  analyzeVoiceNote: vi.fn(),
  readImage: vi.fn(),
  extractLink: vi.fn(),
  saveItem: vi.fn(),
  sendText: vi.fn(),
  askQuestion: vi.fn(),
  downloadMedia: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({ getDb: () => fake.db }));
vi.mock("@/lib/env", () => ({ env: { DEFAULT_TIMEZONE: "Asia/Kolkata" } }));
vi.mock("@/lib/ai/analyze", () => ({ analyzeText: m.analyzeText }));
vi.mock("@/lib/ai/understand", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/understand")>()),
  understand: m.understand,
}));
vi.mock("@/lib/ai/media", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/media")>()),
  analyzeVoiceNote: m.analyzeVoiceNote,
  readImage: m.readImage,
}));
vi.mock("@/lib/ingest/link", () => ({ extractLink: m.extractLink }));
vi.mock("@/lib/ingest/save", () => ({ saveItem: m.saveItem }));
vi.mock("@/lib/channels", () => ({
  getChannel: () => ({ name: "whatsapp", label: "WhatsApp", replyWindow: "24h", downloadMedia: m.downloadMedia }),
}));
vi.mock("@/lib/conversation/answer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/conversation/answer")>()),
  findTargetQuestion: async () => null,
}));
vi.mock("@/lib/messaging/send", () => ({
  sendText: m.sendText,
  askQuestion: m.askQuestion,
  claimPendingNotes: async () => [],
  appendPendingNotes: async (_userId: string, text: string) => text,
}));

const { processMessage } = await import("./process-message");
const { AiQuotaExhaustedError } = await import("@/lib/ai/rate-limit");
const { AI_LIMIT_REPLY } = await import("@/lib/ingest/item");
const { inboundMessageSchema, toInboundEvent } = await import("@/lib/channels/whatsapp/types");

const USER_ID = "00000000-0000-4000-8000-000000000001";
const INBOUND_ID = "00000000-0000-4000-8000-000000000002";
const quota = () => new AiQuotaExhaustedError("gemini-3.5-flash-lite");

type Handler = (ctx: { event: unknown; step: unknown; attempt?: number }) => Promise<unknown>;
const handler = (processMessage as unknown as { fn: Handler }).fn;

const steps: string[] = [];
const step = {
  run: async (id: string, fn: () => Promise<unknown>) => {
    steps.push(id);
    const value = await fn();
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  },
  sendEvent: vi.fn(),
};

/** A WhatsApp message, stored the way ingestEvent stores it: { event, original }. */
function inbound(message: Record<string, unknown>) {
  const original = inboundMessageSchema.parse({ id: "wamid.1", from: "919800000000", timestamp: "1", ...message });
  fake.queue([{ raw: { event: toInboundEvent(original, null), original }, externalMessageId: "wamid.1" }], [{ timezone: "Asia/Kolkata" }]);
  return handler({ event: { data: { inboundMessageId: INBOUND_ID, userId: USER_ID } }, step, attempt: 0 });
}

/** The draft passed to saveItem. */
const savedDraft = () => m.saveItem.mock.calls[0][2];

const NO_AI_FIELDS = {
  summary: null,
  topic: null,
  priority: "medium",
  entities: [],
  actionItems: [],
  suggestedReminders: [],
  dateQuestions: [],
};

beforeEach(() => {
  fake.reset();
  steps.length = 0;
  Object.values(m).forEach((fn) => fn.mockReset());
  m.saveItem.mockResolvedValue({ itemId: "item-1" });
  m.sendText.mockResolvedValue({ status: "sent" });
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("process-message at the daily AI limit", () => {
  it("retries 5 times (rate-limit waits use up retries)", () => {
    expect((processMessage as unknown as { opts: { retries: number } }).opts.retries).toBe(5);
  });

  it("the text analysis over the limit: saves the raw text as a note, no AI fields, and says so", async () => {
    m.analyzeText.mockRejectedValueOnce(quota());
    await inbound({ type: "text", text: { body: "Dentist on the 5th, ask about the crown" } });

    expect(m.saveItem).toHaveBeenCalledExactlyOnceWith(USER_ID, "wamid.1", expect.anything());
    expect(savedDraft()).toMatchObject({
      sourceType: "text",
      contentText: "Dentist on the 5th, ask about the crown",
      contentKind: "note",
      ...NO_AI_FIELDS,
    });
    expect(m.understand).not.toHaveBeenCalled();
    expect(m.sendText).toHaveBeenCalledExactlyOnceWith(USER_ID, AI_LIMIT_REPLY);
    expect(m.askQuestion).not.toHaveBeenCalled();
    expect(steps).toContain("mark-done");
  });

  it("a link read, then understand over the limit: the link is still saved, raw", async () => {
    m.extractLink.mockResolvedValueOnce({
      sourceType: "link",
      sourceUrl: "https://example.com/a",
      title: "Example",
      content: "Body",
      notice: null,
      hint: null,
    });
    m.understand.mockRejectedValueOnce(quota());
    await inbound({ type: "text", text: { body: "read later https://example.com/a" } });

    expect(savedDraft()).toMatchObject({ sourceType: "link", title: "Example", ...NO_AI_FIELDS });
    expect(m.sendText).toHaveBeenCalledExactlyOnceWith(USER_ID, AI_LIMIT_REPLY);
  });

  it("a link whose reading hits the limit: the whole text (URL included) is the note", async () => {
    m.extractLink.mockRejectedValueOnce(quota());
    await inbound({ type: "text", text: { body: "watch later https://youtu.be/abc123" } });

    expect(savedDraft()).toMatchObject({
      sourceType: "text",
      contentText: "watch later https://youtu.be/abc123",
      ...NO_AI_FIELDS,
    });
    expect(m.understand).not.toHaveBeenCalled();
    expect(m.sendText).toHaveBeenCalledExactlyOnceWith(USER_ID, AI_LIMIT_REPLY);
  });

  it("a voice note that can't be transcribed: saved as a placeholder to transcribe later", async () => {
    m.downloadMedia.mockResolvedValueOnce({ data: Buffer.from("ogg"), mimeType: "audio/ogg", fileSize: 3 });
    m.analyzeVoiceNote.mockRejectedValueOnce(quota());
    await inbound({ type: "audio", audio: { id: "media-1", mime_type: "audio/ogg; codecs=opus", voice: true } });

    expect(savedDraft()).toMatchObject({ sourceType: "voice", title: "Voice note", contentText: null, ...NO_AI_FIELDS });
    expect(m.sendText).toHaveBeenCalledExactlyOnceWith(USER_ID, AI_LIMIT_REPLY);
  });

  it("an image that can't be read: saved with its caption", async () => {
    m.downloadMedia.mockResolvedValueOnce({ data: Buffer.from("jpg"), mimeType: "image/jpeg", fileSize: 3 });
    m.readImage.mockRejectedValueOnce(quota());
    await inbound({ type: "image", image: { id: "media-2", mime_type: "image/jpeg", caption: "receipt" } });

    expect(savedDraft()).toMatchObject({ sourceType: "image", title: "Image", contentText: "Note: receipt", ...NO_AI_FIELDS });
    expect(m.sendText).toHaveBeenCalledExactlyOnceWith(USER_ID, AI_LIMIT_REPLY);
  });

  it("greetings need no AI: answered even at the limit", async () => {
    // The real analysis: its shortcut answers before any model call.
    const actual = await vi.importActual<typeof import("@/lib/ai/analyze")>("@/lib/ai/analyze");
    m.analyzeText.mockImplementationOnce(actual.analyzeText);
    await inbound({ type: "text", text: { body: "thanks!" } });
    expect(m.saveItem).not.toHaveBeenCalled();
    expect(m.sendText.mock.calls[0][1]).not.toBe(AI_LIMIT_REPLY);
  });

  it("a row from before Phase T (raw WhatsApp message, no event) is marked ignored, not processed", async () => {
    fake.queue([{ raw: { id: "wamid.old", from: "919800000000", timestamp: "1", type: "text" }, externalMessageId: "wamid.old" }]);
    const result = await handler({ event: { data: { inboundMessageId: INBOUND_ID, userId: USER_ID } }, step, attempt: 0 });
    expect(result).toEqual({ ignored: true });
    expect(fake.ops.some((op) => op.calls.some((c) => c.method === "set" && (c.args[0] as { status?: string }).status === "ignored"))).toBe(true);
    expect(m.sendText).not.toHaveBeenCalled();
  });
});
