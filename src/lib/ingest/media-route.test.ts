import { describe, expect, it } from "vitest";
import {
  baseMimeType,
  fixedReply,
  routeMessage,
  UNREADABLE_REPLY,
  UNSUPPORTED_FORMAT_REPLY,
  UNSUPPORTED_TYPE_REPLY,
} from "./media-route";

describe("routeMessage", () => {
  it("routes text", () => {
    expect(routeMessage({ type: "text" })).toEqual({ type: "text" });
  });

  it.each(["image/jpeg", "image/png", "image/webp"])("reads %s images, with the caption", (mime) => {
    expect(routeMessage({ type: "image", image: { id: "m1", mime_type: mime, caption: " receipt " } })).toEqual({
      type: "image",
      mediaId: "m1",
      mimeType: mime,
      caption: "receipt",
    });
  });

  it("refuses other image formats", () => {
    expect(routeMessage({ type: "image", image: { id: "m1", mime_type: "image/gif" } })).toEqual({ type: "unsupported_format" });
    expect(routeMessage({ type: "image" })).toEqual({ type: "unsupported_format" });
  });

  it("reads PDFs with their filename; other documents are refused", () => {
    expect(
      routeMessage({ type: "document", document: { id: "m2", mime_type: "application/pdf", filename: "Invoice.pdf" } }),
    ).toEqual({ type: "pdf", mediaId: "m2", filename: "Invoice.pdf", caption: "" });
    expect(routeMessage({ type: "document", document: { id: "m2", mime_type: "application/PDF" } })).toMatchObject({
      type: "pdf",
      filename: null,
    });
    expect(
      routeMessage({
        type: "document",
        document: { id: "m3", mime_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
      }),
    ).toEqual({ type: "unsupported_format" });
  });

  it("sends WhatsApp voice notes (OGG/Opus) to Gemini as audio/ogg", () => {
    expect(routeMessage({ type: "audio", audio: { id: "m4", mime_type: "audio/ogg; codecs=opus", voice: true } })).toEqual({
      type: "voice",
      mediaId: "m4",
      mimeType: "audio/ogg",
    });
    expect(routeMessage({ type: "audio", audio: { id: "m5", mime_type: "audio/mpeg" } })).toMatchObject({ mimeType: "audio/mp3" });
    expect(routeMessage({ type: "audio", audio: { id: "m6", mime_type: "audio/amr" } })).toEqual({ type: "unsupported_format" });
  });

  it.each(["sticker", "video", "location", "contacts"])("acknowledges %s as not savable yet", (type) => {
    expect(routeMessage({ type })).toEqual({ type: "unsupported_type" });
  });

  it.each(["unsupported", "reaction", "interactive", "button"])("treats %s as unreadable", (type) => {
    expect(routeMessage({ type })).toEqual({ type: "unreadable" });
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
