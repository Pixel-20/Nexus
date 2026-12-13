import type { InboundMessage } from "@/lib/whatsapp/types";

/**
 * Pure: what to do with an inbound message, by WhatsApp type and MIME type.
 * Media is not downloaded here; this only decides which reader it goes to.
 */

export const UNSUPPORTED_FORMAT_REPLY = "I can read PDFs, images, links, text and voice notes for now.";
export const UNSUPPORTED_TYPE_REPLY = "I can't save that type yet.";
export const UNREADABLE_REPLY = "Sorry, I couldn't read that message.";

export const IMAGE_MIME_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export type ImageMimeType = (typeof IMAGE_MIME_TYPES)[number];

/**
 * WhatsApp audio MIME → the type sent to Gemini. Voice notes are
 * "audio/ogg; codecs=opus" and are sent as plain "audio/ogg".
 */
const AUDIO_MIME_TYPES: Record<string, string> = {
  "audio/ogg": "audio/ogg",
  "audio/opus": "audio/ogg",
  "audio/mpeg": "audio/mp3",
  "audio/mp3": "audio/mp3",
  "audio/aac": "audio/aac",
  "audio/wav": "audio/wav",
  "audio/x-wav": "audio/wav",
  "audio/flac": "audio/flac",
};

/** Message types we acknowledge but can't save yet. */
const UNSUPPORTED_TYPES = new Set(["sticker", "video", "location", "contacts"]);

export type MessageRoute =
  | { type: "text" }
  | { type: "image"; mediaId: string; mimeType: ImageMimeType; caption: string }
  | { type: "pdf"; mediaId: string; filename: string | null; caption: string }
  | { type: "voice"; mediaId: string; mimeType: string }
  /** A document/image/audio in a format we can't read: reply UNSUPPORTED_FORMAT_REPLY. */
  | { type: "unsupported_format" }
  /** sticker / video / location / contacts: reply UNSUPPORTED_TYPE_REPLY. */
  | { type: "unsupported_type" }
  /** Anything else (unsupported, reactions, stray taps): reply UNREADABLE_REPLY. */
  | { type: "unreadable" };

/** "Audio/OGG; codecs=opus" → "audio/ogg". */
export function baseMimeType(mime: string | null | undefined): string {
  return (mime ?? "").split(";")[0].trim().toLowerCase();
}

export function routeMessage(message: Pick<InboundMessage, "type" | "image" | "document" | "audio">): MessageRoute {
  switch (message.type) {
    case "text":
      return { type: "text" };

    case "image": {
      const media = message.image;
      const mime = baseMimeType(media?.mime_type);
      if (!media?.id || !(IMAGE_MIME_TYPES as readonly string[]).includes(mime)) return { type: "unsupported_format" };
      return { type: "image", mediaId: media.id, mimeType: mime as ImageMimeType, caption: media.caption?.trim() ?? "" };
    }

    case "document": {
      const media = message.document;
      if (!media?.id || baseMimeType(media.mime_type) !== "application/pdf") return { type: "unsupported_format" };
      return {
        type: "pdf",
        mediaId: media.id,
        filename: media.filename?.trim() || null,
        caption: media.caption?.trim() ?? "",
      };
    }

    case "audio": {
      const media = message.audio;
      const mime = AUDIO_MIME_TYPES[baseMimeType(media?.mime_type)];
      if (!media?.id || !mime) return { type: "unsupported_format" };
      return { type: "voice", mediaId: media.id, mimeType: mime };
    }

    default:
      return UNSUPPORTED_TYPES.has(message.type) ? { type: "unsupported_type" } : { type: "unreadable" };
  }
}

/** The fixed reply for routes that are not read. */
export function fixedReply(route: MessageRoute): string | null {
  switch (route.type) {
    case "unsupported_format":
      return UNSUPPORTED_FORMAT_REPLY;
    case "unsupported_type":
      return UNSUPPORTED_TYPE_REPLY;
    case "unreadable":
      return UNREADABLE_REPLY;
    default:
      return null;
  }
}
