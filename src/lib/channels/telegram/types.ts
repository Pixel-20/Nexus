import { z } from "zod";
import type { InboundEvent } from "../types";

/**
 * Loose Zod schemas for the Telegram Bot API Update (only the fields we use;
 * unknown fields pass through), and the Update → InboundEvent mapping.
 * https://core.telegram.org/bots/api#update
 */

const fileFields = { file_id: z.string().min(1), file_size: z.number().optional() };

const userSchema = z.looseObject({
  id: z.number(),
  first_name: z.string().optional(),
  username: z.string().optional(),
});

const chatSchema = z.looseObject({ id: z.number(), type: z.string() });

export const photoSizeSchema = z.looseObject({ ...fileFields, width: z.number(), height: z.number() });

export const messageSchema = z.looseObject({
  message_id: z.number(),
  date: z.number(),
  chat: chatSchema,
  from: userSchema.optional(),
  text: z.string().optional(),
  caption: z.string().optional(),
  photo: z.array(photoSizeSchema).optional(),
  document: z.looseObject({ ...fileFields, file_name: z.string().optional(), mime_type: z.string().optional() }).optional(),
  voice: z.looseObject({ ...fileFields, mime_type: z.string().optional(), duration: z.number() }).optional(),
  audio: z.looseObject({ ...fileFields, mime_type: z.string().optional(), file_name: z.string().optional() }).optional(),
  reply_to_message: z.looseObject({ message_id: z.number() }).optional(),
});
export type TelegramMessage = z.infer<typeof messageSchema>;

export const callbackQuerySchema = z.looseObject({
  id: z.string().min(1),
  from: userSchema,
  message: z.looseObject({ message_id: z.number(), chat: chatSchema }).optional(),
  data: z.string().optional(),
});

export const updateSchema = z.looseObject({
  update_id: z.number(),
  message: messageSchema.optional(),
  callback_query: callbackQuerySchema.optional(),
});
export type TelegramUpdate = z.infer<typeof updateSchema>;

/** Message kinds we know but can't save: "I can't save that type yet." (animation is checked before document: it sets both.) */
const UNSUPPORTED_KEYS = ["sticker", "video", "video_note", "animation", "location", "contact"] as const;

const MESSAGE_ID_PREFIX = "tg:";
const CALLBACK_ID_PREFIX = "tg:cb:";

/** Our outbound/reply id format: "<chat_id>:<message_id>" (matches what sendText returns). */
export function telegramMessageRef(chatId: number | string, messageId: number | string): string {
  return `${chatId}:${messageId}`;
}

/** "<chat_id>:<message_id>" → its parts, or null. */
export function parseTelegramMessageRef(ref: string): { chatId: string; messageId: number } | null {
  const match = /^(-?\d+):(\d+)$/.exec(ref);
  return match ? { chatId: match[1], messageId: Number(match[2]) } : null;
}

/** The callback_query id from a tap's externalMessageId ("tg:cb:<id>"), else null. */
export function callbackQueryIdOf(externalMessageId: string): string | null {
  return externalMessageId.startsWith(CALLBACK_ID_PREFIX) ? externalMessageId.slice(CALLBACK_ID_PREFIX.length) || null : null;
}

/**
 * Bot commands → the words the command router already knows:
 * "/connect_calendar" or "/connect_calendar@MyBot" → "connect calendar", "/start" → "/start"
 * (its own command: greeting + help; the bare word "start" stays ordinary text).
 * Only a message that is exactly one command is rewritten; other text is kept as it is.
 */
export function normalizeCommandText(text: string): string {
  const match = /^\/([A-Za-z0-9_]{1,32})(?:@[A-Za-z0-9_]+)?$/.exec(text.trim());
  if (!match) return text;
  const name = match[1].toLowerCase();
  return name === "start" ? "/start" : name.replace(/_/g, " ");
}

function displayNameOf(user: z.infer<typeof userSchema> | undefined): string | null {
  return user?.first_name?.trim() || user?.username?.trim() || null;
}

/** Unix seconds → ISO, clamped to `now`; garbage → now. */
function sentAtOf(date: number, now: Date): string {
  if (!Number.isFinite(date) || date <= 0) return now.toISOString();
  return new Date(Math.min(date * 1000, now.getTime())).toISOString();
}

/** The largest PhotoSize (by pixels, then bytes). */
export function largestPhoto(sizes: readonly z.infer<typeof photoSizeSchema>[]): z.infer<typeof photoSizeSchema> | null {
  let best: z.infer<typeof photoSizeSchema> | null = null;
  for (const size of sizes) {
    const area = size.width * size.height;
    const bestArea = best ? best.width * best.height : -1;
    if (!best || area > bestArea || (area === bestArea && (size.file_size ?? 0) > (best.file_size ?? 0))) best = size;
  }
  return best;
}

function messageEvent(m: TelegramMessage, now: Date): InboundEvent | null {
  if (m.chat.type !== "private" || !m.from) return null;
  const chatId = String(m.chat.id);
  const base = {
    channel: "telegram" as const,
    externalUserId: String(m.from.id),
    chatId,
    externalMessageId: `${MESSAGE_ID_PREFIX}${chatId}:${m.message_id}`,
    displayName: displayNameOf(m.from),
    sentAt: sentAtOf(m.date, now),
    ...(m.reply_to_message ? { replyToMessageId: telegramMessageRef(chatId, m.reply_to_message.message_id) } : {}),
  };
  const caption = m.caption !== undefined ? { caption: m.caption } : {};
  const raw = m as Record<string, unknown>;

  if (m.text !== undefined) return { ...base, type: "text", text: normalizeCommandText(m.text) };

  if (m.photo && m.photo.length > 0) {
    const photo = largestPhoto(m.photo)!;
    return {
      ...base,
      type: "image",
      media: { ref: photo.file_id, mimeType: "image/jpeg", ...caption, ...(photo.file_size ? { sizeBytes: photo.file_size } : {}) },
    };
  }
  if (m.voice) {
    const v = m.voice;
    return {
      ...base,
      type: "audio",
      media: { ref: v.file_id, mimeType: v.mime_type || "audio/ogg", ...caption, ...(v.file_size ? { sizeBytes: v.file_size } : {}) },
    };
  }
  if (m.audio) {
    const a = m.audio;
    return {
      ...base,
      type: "audio",
      media: {
        ref: a.file_id,
        ...(a.mime_type ? { mimeType: a.mime_type } : {}),
        ...(a.file_name ? { filename: a.file_name } : {}),
        ...caption,
        ...(a.file_size ? { sizeBytes: a.file_size } : {}),
      },
    };
  }
  if (UNSUPPORTED_KEYS.some((key) => raw[key] !== undefined)) return { ...base, type: "other", unsupported: true };
  if (m.document) {
    const d = m.document;
    return {
      ...base,
      type: "document",
      media: {
        ref: d.file_id,
        ...(d.mime_type ? { mimeType: d.mime_type } : {}),
        ...(d.file_name ? { filename: d.file_name } : {}),
        ...caption,
        ...(d.file_size ? { sizeBytes: d.file_size } : {}),
      },
    };
  }
  return { ...base, type: "other" };
}

/**
 * Update → InboundEvent, or null for anything we ignore (group/channel chats,
 * update kinds other than message and callback_query).
 */
export function toInboundEvent(update: TelegramUpdate, now: Date = new Date()): InboundEvent | null {
  if (update.message) return messageEvent(update.message, now);

  const cq = update.callback_query;
  if (cq) {
    if (cq.message && cq.message.chat.type !== "private") return null;
    const chatId = String(cq.message?.chat.id ?? cq.from.id);
    return {
      channel: "telegram",
      externalUserId: String(cq.from.id),
      chatId,
      externalMessageId: `${CALLBACK_ID_PREFIX}${cq.id}`,
      displayName: displayNameOf(cq.from),
      sentAt: now.toISOString(),
      type: "interactive",
      tap: { data: cq.data ?? null, unreadable: false },
      ...(cq.message ? { replyToMessageId: telegramMessageRef(chatId, cq.message.message_id) } : {}),
    };
  }
  return null;
}
