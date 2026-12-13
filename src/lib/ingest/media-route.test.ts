import { inboundMessageSchema, toInboundEvent } from "@/lib/channels/whatsapp/types";
import { describe, expect, it } from "vitest";
import {
  baseMimeType,
  fixedReply,
  routeMessage,
  UNREADABLE_REPLY,
  UNSUPPORTED_FORMAT_REPLY,
  UNSUPPORTED_TYPE_REPLY,
} from "./media-route";

/** WhatsApp messages go through the channel's normalizer first, exactly as in production. */
function route(message: Record<string, unknown>) {
  const parsed = inboundMessageSchema.parse({ id: "wamid.1", from: "919800000000", timestamp: "1", ...message });
  return routeMessage(toInboundEvent(parsed, null));
}

describe("routeMessage", () => {
  it("routes text", () => {
    expect(route({ type: "text" })).toEqual({ type: "text" });
  });

  it.each(["image/jpeg", "image/png", "image/webp"])("reads %s images, with the caption", (mime) => {
    expect(route({ type: "image", image: { id: "m1", mime_type: mime, caption: " receipt " } })).toEqual({
      type: "image",
      mediaId: "m1",
      mimeType: mime,
      caption: "receipt",
    });
  });

  it("refuses other image formats", () => {
    expect(route({ type: "image", image: { id: "m1", mime_type: "image/gif" } })).toEqual({ type: "unsupported_format" });
    expect(route({ type: "image" })).toEqual({ type: "unsupported_format" });
  });

  it("reads PDFs with their filename; other documents are refused", () => {
    expect(
      route({ type: "document", document: { id: "m2", mime_type: "application/pdf", filename: "Invoice.pdf" } }),
    ).toEqual({ type: "pdf", mediaId: "m2", filename: "Invoice.pdf", caption: "" });
    expect(route({ type: "document", document: { id: "m2", mime_type: "application/PDF" } })).toMatchObject({
      type: "pdf",
      filename: null,
    });
    expect(
      route({
        type: "document",
        document: { id: "m3", mime_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
      }),
    ).toEqual({ type: "unsupported_format" });
  });

  it("sends WhatsApp voice notes (OGG/Opus) to Gemini as audio/ogg", () => {
    expect(route({ type: "audio", audio: { id: "m4", mime_type: "audio/ogg; codecs=opus", voice: true } })).toEqual({
      type: "voice",
      mediaId: "m4",
      mimeType: "audio/ogg",
    });
    expect(route({ type: "audio", audio: { id: "m5", mime_type: "audio/mpeg" } })).toMatchObject({ mimeType: "audio/mp3" });
    expect(route({ type: "audio", audio: { id: "m6", mime_type: "audio/amr" } })).toEqual({ type: "unsupported_format" });
  });

  it.each(["sticker", "video", "location", "contacts"])("acknowledges %s as not savable yet", (type) => {
    expect(route({ type })).toEqual({ type: "unsupported_type" });
  });

  it.each(["unsupported", "reaction", "interactive", "button"])("treats %s as unreadable", (type) => {
    expect(route({ type })).toEqual({ type: "unreadable" });
  });
});

describe("routeMessage: Telegram events", () => {
  const tg = { channel: "telegram" } as const;
  it("reads photos (image/jpeg), PDFs and voice notes (audio/ogg)", () => {
    expect(routeMessage({ ...tg, type: "image", media: { ref: "f1", mimeType: "image/jpeg", caption: "bill" } })).toEqual({
      type: "image",
      mediaId: "f1",
      mimeType: "image/jpeg",
      caption: "bill",
    });
    expect(routeMessage({ type: "document", media: { ref: "f2", mimeType: "application/pdf", filename: "a.pdf" } })).toMatchObject({
      type: "pdf",
      mediaId: "f2",
      filename: "a.pdf",
    });
    expect(routeMessage({ type: "audio", media: { ref: "f3", mimeType: "audio/ogg" } })).toEqual({
      type: "voice",
      mediaId: "f3",
      mimeType: "audio/ogg",
    });
  });

  it("stickers etc. (unsupported) vs anything else (unreadable)", () => {
    expect(routeMessage({ type: "other", unsupported: true })).toEqual({ type: "unsupported_type" });
    expect(routeMessage({ type: "other" })).toEqual({ type: "unreadable" });
  });
});

describe("fixedReply", () => {
  it("has a reply for every route that isn't read", () => {
    expect(fixedReply({ type: "unsupported_format" })).toBe(UNSUPPORTED_FORMAT_REPLY);
    expect(fixedReply({ type: "unsupported_type" })).toBe(UNSUPPORTED_TYPE_REPLY);
    expect(fixedReply({ type: "unreadable" })).toBe(UNREADABLE_REPLY);
    expect(UNSUPPORTED_FORMAT_REPLY).toBe("I can read PDFs, images, links, text and voice notes for now.");
    expect(UNSUPPORTED_TYPE_REPLY).toBe("I can't save that type yet.");
  });

  it("is null for routes that are read", () => {
    expect(fixedReply({ type: "text" })).toBeNull();
    expect(fixedReply({ type: "voice", mediaId: "m", mimeType: "audio/ogg" })).toBeNull();
  });
});

describe("baseMimeType", () => {
  it("drops parameters and lower-cases", () => {
    expect(baseMimeType("Audio/OGG; codecs=opus")).toBe("audio/ogg");
    expect(baseMimeType(undefined)).toBe("");
  });
});
