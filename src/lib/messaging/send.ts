import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { getChannel } from "@/lib/channels";
import type { OutboundButton } from "@/lib/channels/types";
import { queueTestingModeWarning } from "@/lib/calendar/testing-warning";
import {
  logQuestion,
  MAX_BUTTONS,
  openQuestion,
  type QuestionSpec,
  renderQuestion,
  resolveQuestion,
  setQuestionMessageIds,
  shortenButtonTitle,
} from "@/lib/conversation/questions";
import { getDb } from "@/lib/db/client";
import { pendingNotes, users } from "@/lib/db/schema";
import { envAllowLists, isAllowedSender, maskId } from "./allowlist";
import { formatWithPendingNotes } from "./text";
import { isWithinReplyWindow } from "./window";

/**
 * Channel-neutral sending. Every send loads the user (chat id =
 * users.external_id), checks the allowlist of the user's channel, applies the
 * 24h guard ONLY when the channel has one (WhatsApp), then calls the active
 * channel adapter.
 */

export const MAX_PENDING_NOTES_PER_REPLY = 3;

export type SendResult =
  | { status: "sent"; messageIds: string[] }
  | { status: "queued"; pendingNoteId: string; reason: "reply_window_closed" }
  /** sendText with queueIfClosed: false, outside the window: not sent, not queued. */
  | { status: "dropped"; reason: "reply_window_closed" };

export type ReplyButton = OutboundButton;

type Recipient = { userId: string; chatId: string; windowOpen: boolean };

async function checkRecipient(userId: string): Promise<Recipient> {
  const channel = getChannel();
  const [user] = await getDb()
    .select({ id: users.id, channel: users.channel, externalId: users.externalId, lastInboundAt: users.lastInboundAt })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!user) throw new Error("No user row for reply");
  if (user.channel !== channel.name) throw new Error(`Refusing to send: user is on ${user.channel}, CHANNEL is ${channel.name}`);
  if (!isAllowedSender(user.channel, user.externalId, envAllowLists())) {
    throw new Error(`Refusing to send to non-allowlisted recipient ${maskId(user.externalId)}`);
  }
  const windowOpen = channel.replyWindow === "24h" ? isWithinReplyWindow(user.lastInboundAt, new Date()) : true;
  return { userId: user.id, chatId: user.externalId, windowOpen };
}

async function queueAsPendingNote(recipient: Recipient, body: string): Promise<SendResult> {
  const [note] = await getDb()
    .insert(pendingNotes)
    .values({ userId: recipient.userId, text: body.trim() })
    .returning({ id: pendingNotes.id });
  console.warn("[messaging] reply window closed; stored as pending note", {
    to: maskId(recipient.chatId),
    pendingNoteId: note.id,
  });
  return { status: "queued", pendingNoteId: note.id, reason: "reply_window_closed" };
}

/**
 * Sends a text reply. On WhatsApp it never sends outside the 24h window: if
 * the user's last inbound message is older than 23h50m the text is stored in
 * `pending_notes` instead, to be appended to their next reply. With
 * `queueIfClosed: false` (a notice that is only worth sending now, like
 * "⏳ busy"), it is dropped instead.
 */
export async function sendText(userId: string, body: string, opts: { queueIfClosed?: boolean } = {}): Promise<SendResult> {
  if (!body.trim()) throw new Error("Refusing to send an empty message");
  const recipient = await checkRecipient(userId);
  if (!recipient.windowOpen) {
    if (opts.queueIfClosed === false) return { status: "dropped", reason: "reply_window_closed" };
    return queueAsPendingNote(recipient, body);
  }
  return { status: "sent", messageIds: await getChannel().sendText(recipient.chatId, body) };
}

/** sendText by user id (kept for background jobs). */
export const sendTextToUser = sendText;

/** Validates and shortens buttons: 1 to `max` (the channel's limit), titles ≤ 20 chars at a word boundary and unique, ids ≤ 256. */
export function prepareButtons(buttons: readonly ReplyButton[], max: number = MAX_BUTTONS): ReplyButton[] {
  if (buttons.length < 1 || buttons.length > max) throw new Error(`Need 1 to ${max} buttons`);
  const out = buttons.map((b) => ({ id: b.id, title: shortenButtonTitle(b.title) }));
  if (out.some((b) => !b.id || b.id.length > 256 || !b.title)) throw new Error("Invalid button id or title");
  if (new Set(out.map((b) => b.title)).size !== out.length) throw new Error("Button titles must be unique");
  return out;
}

/** Text with up to the channel's maxButtons buttons. Same 24h guard as sendText. Returns all message ids. */
export async function sendButtons(userId: string, bodyText: string, buttons: readonly ReplyButton[]): Promise<SendResult> {
  const prepared = prepareButtons(buttons, getChannel().maxButtons);
  if (!bodyText.trim()) throw new Error("Refusing to send an empty message");
  const recipient = await checkRecipient(userId);
  if (!recipient.windowOpen) return queueAsPendingNote(recipient, bodyText);
  return { status: "sent", messageIds: await getChannel().sendButtons(recipient.chatId, bodyText, prepared) };
}

export type AskResult = { questionId: string; status: "sent" | "cancelled"; messageIds: string[] };

/**
 * Opens the question (superseding any open one), then sends it: up to the
 * channel's maxButtons options as buttons, more as a numbered list, none as a free-text question. Saves the
 * sent message ids on the question (outbound_message_ids). If the 24h guard
 * queues it instead, or the send fails, the question is cancelled — never
 * left open unseen. Pending notes are not added here: the caller delivers
 * them with the reply.
 */
export async function askQuestion(userId: string, spec: QuestionSpec): Promise<AskResult> {
  const question = await openQuestion(userId, spec);
  const rendered = renderQuestion(question.id, question.question, question.options, getChannel().maxButtons);

  let result: SendResult;
  try {
    result =
      rendered.mode === "buttons"
        ? await sendButtons(userId, rendered.body, rendered.buttons)
        : await sendText(userId, rendered.body);
  } catch (err) {
    await resolveQuestion(question.id, userId, "cancelled");
    throw err;
  }

  if (result.status !== "sent") {
    await resolveQuestion(question.id, userId, "cancelled");
    return { questionId: question.id, status: "cancelled", messageIds: [] };
  }
  await setQuestionMessageIds(question.id, userId, result.messageIds);
  logQuestion("asked", { questionId: question.id, kind: question.kind, mode: rendered.mode, messages: result.messageIds.length });
  return { questionId: question.id, status: "sent", messageIds: result.messageIds };
}

/**
 * Returns `text` plus up to 3 undelivered pending notes (oldest first) under a
 * "—" line, and marks those notes delivered. Use for every reply.
 */
export async function appendPendingNotes(userId: string, text: string): Promise<string> {
  return formatWithPendingNotes(text, await claimPendingNotes(userId));
}

/**
 * Claims up to 3 undelivered pending notes (oldest first) and marks them
 * delivered, in a single UPDATE … RETURNING so two concurrent callers can
 * never both deliver the same note.
 */
export async function claimPendingNotes(userId: string): Promise<string[]> {
  await queueTestingModeWarning(userId);

  const db = getDb();
  const oldestUndelivered = db
    .select({ id: pendingNotes.id })
    .from(pendingNotes)
    .where(and(eq(pendingNotes.userId, userId), isNull(pendingNotes.deliveredAt)))
    .orderBy(asc(pendingNotes.createdAt))
    .limit(MAX_PENDING_NOTES_PER_REPLY);

  const claimed = await db
    .update(pendingNotes)
    .set({ deliveredAt: new Date() })
    .where(
      and(
        eq(pendingNotes.userId, userId),
        isNull(pendingNotes.deliveredAt),
        inArray(pendingNotes.id, oldestUndelivered),
      ),
    )
    .returning({ text: pendingNotes.text, createdAt: pendingNotes.createdAt });

  claimed.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  return claimed.map((n) => n.text);
}
