import { describe, expect, it } from "vitest";
import {
  extractMessages,
  inboundMessageSchema,
  isUnreadableTap,
  messageTime,
  toInboundReply,
  toInboundType,
  webhookPayloadSchema,
} from "./types";

const payload = {
  object: "whatsapp_business_account",
  entry: [
    {
      id: "WABA_ID",
      changes: [
        {
          field: "messages",
          value: {
            messaging_product: "whatsapp",
            metadata: { display_phone_number: "15550001111", phone_number_id: "PHONE_ID" },
            contacts: [{ profile: { name: "Asha" }, wa_id: "919876543210" }],
            messages: [
              {
                from: "919876543210",
                id: "wamid.TEXT",
                timestamp: "1765540800",
                type: "text",
                text: { body: "hello" },
                some_future_field: { x: 1 },
              },
              {
                from: "919876543210",
                id: "wamid.DOC",
                timestamp: "1765540801",
                type: "document",
                document: { id: "MEDIA", mime_type: "application/pdf", filename: "a.pdf", caption: "c" },
              },
            ],
          },
        },
        {
          field: "messages",
          value: {
            messaging_product: "whatsapp",
            statuses: [{ id: "wamid.OUT", status: "delivered", timestamp: "1", recipient_id: "919876543210" }],
          },
        },
      ],
    },
  ],
};

describe("webhook payload", () => {
  it("parses messages, contacts and statuses, keeping unknown fields", () => {
    const parsed = webhookPayloadSchema.parse(payload);
    const msg = parsed.entry[0].changes[0].value.messages![0];
    expect(msg.text?.body).toBe("hello");
    expect((msg as Record<string, unknown>).some_future_field).toEqual({ x: 1 });
    expect(parsed.entry[0].changes[1].value.statuses![0].status).toBe("delivered");
  });

  it("extracts messages with display names and ignores status-only changes", () => {
    const out = extractMessages(webhookPayloadSchema.parse(payload));
    expect(out.map((m) => m.message.id)).toEqual(["wamid.TEXT", "wamid.DOC"]);
    expect(out[0].displayName).toBe("Asha");
    expect(out[1].message.document?.filename).toBe("a.pdf");
  });

  it("rejects a payload without entries", () => {
    expect(webhookPayloadSchema.safeParse({ object: "x" }).success).toBe(false);
  });
});

describe("toInboundType", () => {
  it("maps known types and falls back to other", () => {
    expect(toInboundType("audio")).toBe("audio");
    expect(toInboundType("sticker")).toBe("other");
  });

  it("maps interactive and button to interactive", () => {
    expect(toInboundType("interactive")).toBe("interactive");
    expect(toInboundType("button")).toBe("interactive");
  });
});

const base = { from: "919876543210", id: "wamid.IN", timestamp: "1765540800" };

describe("interactive replies", () => {
  it("parses a reply-button tap with its context", () => {
    const msg = inboundMessageSchema.parse({
      ...base,
      context: { from: "15550001111", id: "wamid.QUESTION" },
      type: "interactive",
      interactive: { type: "button_reply", button_reply: { id: "q-id:yes", title: "Add reminder" } },
    });
    expect(toInboundReply(msg)).toEqual({
      text: null,
      buttonId: "q-id:yes",
      buttonTitle: "Add reminder",
      contextId: "wamid.QUESTION",
      errorCodes: [],
    });
  });

  it("parses a list pick", () => {
    const msg = inboundMessageSchema.parse({
      ...base,
      context: { id: "wamid.QUESTION" },
      type: "interactive",
      interactive: { type: "list_reply", list_reply: { id: "q-id:d2", title: "Fri 5 Jan", description: "x" } },
    });
    expect(toInboundReply(msg)).toMatchObject({ buttonId: "q-id:d2", buttonTitle: "Fri 5 Jan" });
  });

  it("parses the type \"button\" shape (payload + text)", () => {
    const msg = inboundMessageSchema.parse({
      ...base,
      context: { from: "15550001111", id: "wamid.QUESTION" },
      type: "button",
      button: { payload: "q-id:no", text: "No thanks" },
    });
    expect(toInboundReply(msg)).toMatchObject({ buttonId: "q-id:no", buttonTitle: "No thanks", contextId: "wamid.QUESTION" });
  });

  it("parses a swipe-reply as text plus context.id", () => {
    const msg = inboundMessageSchema.parse({
      ...base,
      context: { from: "15550001111", id: "wamid.QUESTION" },
      type: "text",
      text: { body: "the 6th" },
    });
    expect(toInboundReply(msg)).toEqual({
      text: "the 6th",
      buttonId: null,
      buttonTitle: null,
      contextId: "wamid.QUESTION",
      errorCodes: [],
    });
  });

  it("recognises a WhatsApp Web tap that arrived as a 131000 error with context.id", () => {
    const msg = inboundMessageSchema.parse({
      ...base,
      context: { from: "15550001111", id: "wamid.QUESTION" },
      type: "unsupported",
      errors: [
        {
          code: 131000,
          title: "Something went wrong",
          message: "Something went wrong",
          error_data: { details: "Unable to process the message" },
        },
      ],
    });
    const reply = toInboundReply(msg);
    expect(reply).toMatchObject({ buttonId: null, contextId: "wamid.QUESTION", errorCodes: [131000] });
    expect(isUnreadableTap(reply)).toBe(true);
  });

  it("does not treat other errors, or a 131000 without context, as a tap", () => {
    const other = toInboundReply(
      inboundMessageSchema.parse({ ...base, context: { id: "wamid.Q" }, type: "unsupported", errors: [{ code: 131051 }] }),
    );
    expect(isUnreadableTap(other)).toBe(false);
    const noContext = toInboundReply(inboundMessageSchema.parse({ ...base, type: "unsupported", errors: [{ code: 131000 }] }));
    expect(isUnreadableTap(noContext)).toBe(false);
  });

  it("ignores text on non-text messages", () => {
    const msg = inboundMessageSchema.parse({ ...base, type: "image", image: { id: "M" }, text: { body: "x" } });
    expect(toInboundReply(msg).text).toBeNull();
  });
});

describe("messageTime", () => {
  const now = new Date("2026-12-12T12:00:00Z");
  it("parses unix seconds", () => {
    expect(messageTime("1765540800", now).toISOString()).toBe("2025-12-12T12:00:00.000Z");
  });
  it("clamps future timestamps and falls back to now on garbage", () => {
    expect(messageTime("99999999999", now)).toEqual(now);
    expect(messageTime("abc", now)).toEqual(now);
    expect(messageTime("", now)).toEqual(now);
  });
});
