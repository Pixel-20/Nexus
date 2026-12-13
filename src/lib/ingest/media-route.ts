import type { InboundEvent } from "@/lib/channels/types";

/**
 * Pure: what to do with an inbound event, by its normalized type and MIME type.
 * Media is not downloaded here; this only decides which reader it goes to.
 */

export const UNSUPPORTED_FORMAT_REPLY = "I can read PDFs, images, links, text and voice notes for now.";
export const UNSUPPORTED_TYPE_REPLY = "I can't save that type yet.";
export const UNREADABLE_REPLY = "Sorry, I couldn't read that message.";

export const IMAGE_MIME_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export type ImageMimeType = (typeof IMAGE_MIME_TYPES)[number];

/**
 * Audio MIME → the type sent to Gemini. WhatsApp voice notes are
 * "audio/ogg; codecs=opus", Telegram's "audio/ogg"; both go as plain "audio/ogg".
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

export function routeMessage(event: Pick<InboundEvent, "type" | "media" | "unsupported">): MessageRoute {
  const media = event.media;
  switch (event.type) {
    case "text":
      return { type: "text" };

    case "image": {
      const mime = baseMimeType(media?.mimeType);
      if (!media?.ref || !(IMAGE_MIME_TYPES as readonly string[]).includes(mime)) return { type: "unsupported_format" };
      return { type: "image", mediaId: media.ref, mimeType: mime as ImageMimeType, caption: media.caption?.trim() ?? "" };
    }

    case "document": {
      if (!media?.ref || baseMimeType(media.mimeType) !== "application/pdf") return { type: "unsupported_format" };
      return {
        type: "pdf",
        mediaId: media.ref,
        filename: media.filename?.trim() || null,
        caption: media.caption?.trim() ?? "",
      };
    }

    case "audio": {
      const mime = AUDIO_MIME_TYPES[baseMimeType(media?.mimeType)];
      if (!media?.ref || !mime) return { type: "unsupported_format" };
      return { type: "voice", mediaId: media.ref, mimeType: mime };
    }

    default:
      return event.unsupported ? { type: "unsupported_type" } : { type: "unreadable" };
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
