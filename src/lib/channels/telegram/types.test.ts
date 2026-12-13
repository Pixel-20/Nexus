import { describe, expect, it } from "vitest";
import { inboundEventSchema } from "../types";
import { callbackQueryIdOf, normalizeCommandText, parseTelegramMessageRef, toInboundEvent, updateSchema } from "./types";

const NOW = new Date("2026-12-13T10:00:00Z");
const DATE = Math.floor(new Date("2026-12-13T09:59:00Z").getTime() / 1000);
const from = { id: 111222333, is_bot: false, first_name: "Asha", username: "asha" };
const chat = { id: 111222333, type: "private", first_name: "Asha" };

function message(fields: Record<string, unknown>) {
  return { update_id: 1, message: { message_id: 7, date: DATE, chat, from, ...fields } };
}
const event = (update: unknown) => toInboundEvent(updateSchema.parse(update), NOW);

describe("toInboundEvent (Telegram)", () => {
  it("text: ids, chat, time, display name", () => {
    const e = event(message({ text: "Dentist on Friday" }));
    expect(e).toEqual({
      channel: "telegram",
      externalUserId: "111222333",
      chatId: "111222333",
      externalMessageId: "tg:111222333:7",
      displayName: "Asha",
      sentAt: "2026-12-13T09:59:00.000Z",
      type: "text",
      text: "Dentist on Friday",
    });
    expect(inboundEventSchema.safeParse(e).success).toBe(true);
  });

  it("photo: the largest PhotoSize, image/jpeg, caption", () => {
    const e = event(
      message({
        caption: "receipt",
        photo: [
          { file_id: "small", file_unique_id: "u1", width: 90, height: 60, file_size: 1000 },
          { file_id: "large", file_unique_id: "u3", width: 1280, height: 853, file_size: 90000 },
          { file_id: "medium", file_unique_id: "u2", width: 320, height: 213, file_size: 9000 },
        ],
      }),
    );
    expect(e).toMatchObject({ type: "image", media: { ref: "large", mimeType: "image/jpeg", caption: "receipt", sizeBytes: 90000 } });
    expect(e?.text).toBeUndefined();
  });

  it("voice: type audio, MIME from the message (default audio/ogg)", () => {
    const voice = { file_id: "v1", file_unique_id: "uv", duration: 3, file_size: 5000 };
    expect(event(message({ voice: { ...voice, mime_type: "audio/ogg" } }))).toMatchObject({
      type: "audio",
      media: { ref: "v1", mimeType: "audio/ogg", sizeBytes: 5000 },
    });
    expect(event(message({ voice }))?.media?.mimeType).toBe("audio/ogg");
  });

  it("audio file: type audio with its own MIME and file name", () => {
    expect(event(message({ audio: { file_id: "a1", file_unique_id: "ua", duration: 60, mime_type: "audio/mpeg", file_name: "x.mp3" } }))).toMatchObject({
      type: "audio",
      media: { ref: "a1", mimeType: "audio/mpeg", filename: "x.mp3" },
    });
  });

  it("document: MIME, file name, caption", () => {
    const e = event(
      message({
        caption: "invoice",
        document: { file_id: "d1", file_unique_id: "ud", file_name: "Invoice.pdf", mime_type: "application/pdf", file_size: 20000 },
      }),
    );
    expect(e).toMatchObject({
      type: "document",
      media: { ref: "d1", mimeType: "application/pdf", filename: "Invoice.pdf", caption: "invoice", sizeBytes: 20000 },
    });
  });

  it("reply_to_message → replyToMessageId '<chat_id>:<message_id>' (matches our outbound ids)", () => {
    const e = event(message({ text: "the 6th", reply_to_message: { message_id: 5, date: DATE, chat } }));
    expect(e?.replyToMessageId).toBe("111222333:5");
  });

  it("callback_query → an interactive tap on the tapped message", () => {
    const e = event({
      update_id: 2,
      callback_query: {
        id: "4382bfdwdsb323b2d9",
        from,
        chat_instance: "-123",
        message: { message_id: 9, date: DATE, chat, text: "Add it?" },
        data: "0123456789abcdef0123456789abcdef:yes",
      },
    });
    expect(e).toEqual({
      channel: "telegram",
      externalUserId: "111222333",
      chatId: "111222333",
      externalMessageId: "tg:cb:4382bfdwdsb323b2d9",
      displayName: "Asha",
      sentAt: NOW.toISOString(),
      type: "interactive",
      tap: { data: "0123456789abcdef0123456789abcdef:yes", unreadable: false },
      replyToMessageId: "111222333:9",
    });
    expect(callbackQueryIdOf(e!.externalMessageId)).toBe("4382bfdwdsb323b2d9");
    expect(parseTelegramMessageRef(e!.replyToMessageId!)).toEqual({ chatId: "111222333", messageId: 9 });
  });

  it("ignores group chats (messages and taps) and unknown update kinds", () => {
    const group = { id: -1001234, type: "supergroup", title: "Team" };
    expect(event({ update_id: 3, message: { message_id: 1, date: DATE, chat: group, from, text: "hi" } })).toBeNull();
    expect(
      event({ update_id: 4, callback_query: { id: "c", from, chat_instance: "x", message: { message_id: 1, date: DATE, chat: group }, data: "a:b" } }),
    ).toBeNull();
    expect(event({ update_id: 5, edited_message: { message_id: 1, date: DATE, chat, from, text: "edit" } })).toBeNull();
  });

  it("stickers, videos etc. are 'other' (unsupported); an animation is not mistaken for its document", () => {
    expect(event(message({ sticker: { file_id: "s", file_unique_id: "us", width: 1, height: 1, is_animated: false } }))).toMatchObject({
      type: "other",
      unsupported: true,
    });
    expect(
      event(message({ animation: { file_id: "g", file_unique_id: "ug" }, document: { file_id: "g", file_unique_id: "ug", mime_type: "video/mp4" } })),
    ).toMatchObject({ type: "other", unsupported: true });
    expect(event(message({ dice: { emoji: "🎲", value: 3 } }))).toMatchObject({ type: "other" });
  });
});

describe("normalizeCommandText", () => {
  it("turns bot commands into the router's words", () => {
    expect(normalizeCommandText("/connect_calendar@NexusBot")).toBe("connect calendar");
    expect(normalizeCommandText("/connect_calendar")).toBe("connect calendar");
    expect(normalizeCommandText("/start")).toBe("/start");
    expect(normalizeCommandText("/start@NexusBot")).toBe("/start");
    expect(normalizeCommandText("/Calendar_Status")).toBe("calendar status");
  });

  it("leaves other text alone (typed words still work as they are)", () => {
    expect(normalizeCommandText("connect calendar")).toBe("connect calendar");
    expect(normalizeCommandText("/remind me at 5")).toBe("/remind me at 5");
    expect(normalizeCommandText("a/b")).toBe("a/b");
  });

  it("applies to text messages", () => {
    expect(event(message({ text: "/connect_calendar@NexusBot" }))?.text).toBe("connect calendar");
  });
});
