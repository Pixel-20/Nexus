import { z } from "zod";
import type { MediaFile } from "./media";

/**
 * The channel layer: one adapter per messaging platform (WhatsApp, Telegram).
 * Only one is active (env.CHANNEL). Everything after the webhook works on the
 * normalized InboundEvent and sends through the Channel interface.
 */

export const CHANNEL_NAMES = ["whatsapp", "telegram"] as const;
export type ChannelName = (typeof CHANNEL_NAMES)[number];

export const INBOUND_TYPES = ["text", "image", "document", "audio", "interactive", "other"] as const;
export type InboundType = (typeof INBOUND_TYPES)[number];

/**
 * One inbound message or tap, normalized. Plain JSON: it is stored in
 * inbound_messages.raw.event and read back by process-message.
 */
export const inboundEventSchema = z.object({
  channel: z.enum(CHANNEL_NAMES),
  /** WhatsApp wa_id or Telegram user id (users.external_id). */
  externalUserId: z.string().min(1),
  /** Where replies go. WhatsApp: the wa_id; Telegram: the private chat id (same number as the user id). */
  chatId: z.string().min(1),
  /** Globally unique idempotency key (WhatsApp wamid, Telegram "tg:…"). */
  externalMessageId: z.string().min(1),
  displayName: z.string().nullable(),
  /** When the user sent it (ISO), never in the future. */
  sentAt: z.string(),
  type: z.enum(INBOUND_TYPES),
  text: z.string().optional(),
  media: z
    .object({
      ref: z.string().min(1),
      mimeType: z.string().optional(),
      filename: z.string().optional(),
      caption: z.string().optional(),
      sizeBytes: z.number().optional(),
    })
    .optional(),
  /** A button tap. data = our button id (null if the platform didn't deliver it: WhatsApp's 131000). */
  tap: z.object({ data: z.string().nullable(), unreadable: z.boolean() }).optional(),
  /** The id of our message this one replies to (swipe-reply) or whose button was tapped. */
  replyToMessageId: z.string().optional(),
  /** A kind we know but can't save (sticker, video, location, contact…): "I can't save that type yet." */
  unsupported: z.boolean().optional(),
});
export type InboundEvent = z.infer<typeof inboundEventSchema>;

/** The parts of an inbound event the question/answer flow needs. */
export type InboundAnswer = Pick<InboundEvent, "text" | "tap" | "replyToMessageId">;

export type OutboundButton = { id: string; title: string };

export interface Channel {
  name: ChannelName;
  /** "WhatsApp" / "Telegram", for user-facing text. */
  label: string;
  /** WhatsApp only allows free-form replies within 24h of the user's last message. */
  replyWindow: "24h" | "none";
  /** Most buttons one question may show (WhatsApp 3 reply buttons; Telegram 8, one per row). More → a numbered list. */
  maxButtons: number;
  /** Sends text (split as needed). Returns the outbound message ids. */
  sendText(chatId: string, text: string): Promise<string[]>;
  /** Sends text with up to maxButtons buttons (already shortened by the caller). Returns all outbound message ids. */
  sendButtons(chatId: string, text: string, buttons: OutboundButton[]): Promise<string[]>;
  downloadMedia(ref: string): Promise<MediaFile>;
  /** Best effort, first step of processing (Telegram: answer the tap, typing indicator). */
  onProcessingStart?(event: InboundEvent): Promise<void>;
  /** Best effort "typing…" again (Telegram), e.g. when a step retries after a rate-limit wait. */
  sendTyping?(chatId: string): Promise<void>;
}
