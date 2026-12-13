import { RetryAfterError } from "inngest";
import { jitterMs } from "@/lib/ai/rate-limit";
import { compactButtonId } from "@/lib/conversation/match";
import { env } from "@/lib/env";
import { splitMessage } from "@/lib/messaging/text";
import { MAX_MEDIA_BYTES, MediaDownloadError, type MediaFile, MediaTooLargeError, readCapped } from "../media";
import { requireVar } from "../require-var";
import type { Channel, InboundEvent, OutboundButton } from "../types";
import { toTelegramHtml } from "./format";
import { callbackQueryIdOf, parseTelegramMessageRef, telegramMessageRef } from "./types";

/**
 * Telegram Bot API adapter: POST https://api.telegram.org/bot<TOKEN>/<method>
 * with a JSON body, plain fetch. The token is part of every URL (API and file
 * downloads), so URLs are never logged or put in an error.
 */

const API_BASE = "https://api.telegram.org";
const REQUEST_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 45_000;
/** sendMessage: 1-4096 characters after entities parsing. Split below it, before converting to HTML. */
export const MAX_TELEGRAM_TEXT = 4000;
/** InlineKeyboardButton.callback_data: 1-64 bytes. */
export const MAX_CALLBACK_DATA_BYTES = 64;

/** A Bot API call that returned ok: false (or no usable response). Never carries the token or URL. */
export class TelegramApiError extends Error {
  constructor(
    readonly errorCode: number,
    readonly description: string,
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(`Telegram API error ${errorCode}: ${description}`);
    this.name = "TelegramApiError";
  }
}

type ApiBody = {
  ok?: unknown;
  result?: unknown;
  error_code?: unknown;
  description?: unknown;
  parameters?: { retry_after?: unknown };
};

/**
 * Pure: a failed Bot API response → the error to throw. A 429 with
 * parameters.retry_after becomes an Inngest RetryAfterError (that delay plus
 * jitter), so the step retries later instead of at once.
 */
export function telegramError(body: unknown, httpStatus: number, random?: () => number): TelegramApiError | RetryAfterError {
  const b = (body ?? {}) as ApiBody;
  const code = typeof b.error_code === "number" ? b.error_code : httpStatus;
  const description = typeof b.description === "string" ? b.description.slice(0, 300) : "no description";
  const retryAfter = typeof b.parameters?.retry_after === "number" ? b.parameters.retry_after : null;
  const error = new TelegramApiError(code, description, retryAfter);
  if (code === 429 && retryAfter !== null) {
    return new RetryAfterError(error.message, retryAfter * 1000 + jitterMs(random), { cause: error });
  }
  return error;
}

function token(): string {
  return requireVar(env.TELEGRAM_BOT_TOKEN, "TELEGRAM_BOT_TOKEN");
}

/** Calls a Bot API method; returns `result` or throws (see telegramError). */
export async function callTelegram<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/bot${token()}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    // Never the fetch error's message: it could include the URL.
    throw new TelegramApiError(0, `${method}: network error (${(err as Error)?.name ?? "unknown"})`);
  }
  const body = (await res.json().catch(() => null)) as ApiBody | null;
  if (body?.ok === true) return body.result as T;
  throw telegramError(body, res.status);
}

type SentMessage = { message_id: number; chat: { id: number } };

/** True when Telegram rejected our HTML (so the chunk is re-sent as plain text). */
function isParseError(err: unknown): boolean {
  return err instanceof TelegramApiError && err.errorCode === 400 && /can't parse entities/i.test(err.description);
}

async function sendChunk(chatId: string, chunk: string, replyMarkup?: unknown): Promise<string> {
  const params = {
    chat_id: chatId,
    link_preview_options: { is_disabled: true },
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  };
  let sent: SentMessage;
  try {
    sent = await callTelegram<SentMessage>("sendMessage", { ...params, text: toTelegramHtml(chunk), parse_mode: "HTML" });
  } catch (err) {
    if (!isParseError(err)) throw err;
    sent = await callTelegram<SentMessage>("sendMessage", { ...params, text: chunk });
  }
  return telegramMessageRef(sent.chat?.id ?? chatId, sent.message_id);
}

async function sendText(chatId: string, text: string): Promise<string[]> {
  const ids: string[] = [];
  for (const chunk of splitMessage(text, MAX_TELEGRAM_TEXT)) ids.push(await sendChunk(chatId, chunk));
  return ids;
}

/** Our button id → callback_data: "<questionId without dashes>:<optionId>", asserted ≤ 64 bytes. */
export function toCallbackData(buttonId: string): string {
  const data = compactButtonId(buttonId);
  const bytes = Buffer.byteLength(data, "utf8");
  if (bytes < 1 || bytes > MAX_CALLBACK_DATA_BYTES) throw new Error(`callback_data must be 1-${MAX_CALLBACK_DATA_BYTES} bytes`);
  return data;
}

/** Inline keyboard, one button per row. The last chunk of the text carries it. */
export function inlineKeyboard(buttons: readonly OutboundButton[]) {
  return { inline_keyboard: buttons.map((b) => [{ text: b.title, callback_data: toCallbackData(b.id) }]) };
}

async function sendButtons(chatId: string, text: string, buttons: OutboundButton[]): Promise<string[]> {
  const keyboard = inlineKeyboard(buttons);
  const chunks = splitMessage(text, MAX_TELEGRAM_TEXT);
  if (chunks.length === 0) throw new Error("Refusing to send an empty message");
  const ids: string[] = [];
  for (const chunk of chunks.slice(0, -1)) ids.push(await sendChunk(chatId, chunk));
  ids.push(await sendChunk(chatId, chunks[chunks.length - 1], keyboard));
  return ids;
}

async function bestEffort(label: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    const code = err instanceof TelegramApiError ? err.errorCode : undefined;
    console.info(`[telegram] ${label} failed (ignored)`, { code });
  }
}

/**
 * A tap: answer the callback query first (stops the button's spinner), then
 * remove the old keyboard so it can't be tapped again. Always: "typing…".
 */
async function onProcessingStart(event: InboundEvent): Promise<void> {
  const callbackId = callbackQueryIdOf(event.externalMessageId);
  if (callbackId) {
    await bestEffort("answerCallbackQuery", () => callTelegram("answerCallbackQuery", { callback_query_id: callbackId }));
    const tapped = event.replyToMessageId ? parseTelegramMessageRef(event.replyToMessageId) : null;
    if (tapped) {
      await bestEffort("editMessageReplyMarkup", () =>
        callTelegram("editMessageReplyMarkup", {
          chat_id: tapped.chatId,
          message_id: tapped.messageId,
          reply_markup: { inline_keyboard: [] },
        }),
      );
    }
  }
  await sendTyping(event.chatId);
}

/** "typing…" (best effort): Telegram shows it for ~5 s or until the next message. */
async function sendTyping(chatId: string): Promise<void> {
  await bestEffort("sendChatAction", () => callTelegram("sendChatAction", { chat_id: chatId, action: "typing" }));
}

/** Inline keyboards can be long; one button per row keeps them readable. */
export const TELEGRAM_MAX_BUTTONS = 8;

type TelegramFile = { file_id: string; file_size?: number; file_path?: string };

/**
 * getFile(file_id) → GET https://api.telegram.org/file/bot<TOKEN>/<file_path>.
 * Bot API downloads stop at 20 MB: bigger files are MediaTooLargeError.
 */
async function downloadMedia(fileId: string): Promise<MediaFile> {
  let file: TelegramFile;
  try {
    file = await callTelegram<TelegramFile>("getFile", { file_id: fileId });
  } catch (err) {
    if (err instanceof TelegramApiError) {
      if (/file is too big/i.test(err.description)) throw new MediaTooLargeError(null);
      throw new MediaDownloadError("metadata", err.errorCode || null, err.errorCode, err.description, "Telegram");
    }
    throw err;
  }
  if (file.file_size !== undefined && file.file_size > MAX_MEDIA_BYTES) throw new MediaTooLargeError(file.file_size);
  if (!file.file_path) throw new MediaDownloadError("metadata", null, undefined, "no file_path", "Telegram");

  const path = file.file_path.split("/").map(encodeURIComponent).join("/");
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/file/bot${token()}/${path}`, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  } catch (err) {
    throw new MediaDownloadError("download", null, undefined, (err as Error)?.name ?? "network error", "Telegram");
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new MediaDownloadError("download", res.status, undefined, "download failed", "Telegram");
  }
  const data = await readCapped(res, MAX_MEDIA_BYTES);
  const mimeType = res.headers.get("content-type")?.split(";")[0].trim() || "application/octet-stream";
  return { data, mimeType, fileSize: data.byteLength };
}

export const telegramChannel: Channel = {
  name: "telegram",
  label: "Telegram",
  replyWindow: "none",
  maxButtons: TELEGRAM_MAX_BUTTONS,
  sendText,
  sendButtons,
  downloadMedia,
  onProcessingStart,
  sendTyping,
};
