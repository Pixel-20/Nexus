import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { queueTestingModeWarning } from "@/lib/calendar/testing-warning";
import { getDb } from "@/lib/db/client";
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
import { pendingNotes, users } from "@/lib/db/schema";
import { env } from "@/lib/env";
import { isAllowedWaId, maskWaId } from "./allowlist";
import { formatWithPendingNotes, splitMessage } from "./text";
import { isWithinReplyWindow } from "./window";

const GRAPH_BASE_URL = "https://graph.facebook.com";
const REQUEST_TIMEOUT_MS = 15_000;
export const MAX_PENDING_NOTES_PER_REPLY = 3;

/** Non-2xx from the Graph API. Carries Meta's error code/message only — never request headers. */
export class WhatsAppApiError extends Error {
  constructor(
    readonly httpStatus: number,
    readonly code: number | undefined,
    readonly metaMessage: string,
  ) {
    super(`WhatsApp API error (HTTP ${httpStatus}, code ${code ?? "unknown"}): ${metaMessage}`);
    this.name = "WhatsAppApiError";
  }
}

async function postMessages(payload: Record<string, unknown>): Promise<unknown> {
  const url = `${GRAPH_BASE_URL}/${env.GRAPH_API_VERSION}/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.WHATSAPP_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const error = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
    const code = typeof error?.code === "number" ? error.code : undefined;
    const message = typeof error?.message === "string" ? error.message.slice(0, 500) : "no error message";
    throw new WhatsAppApiError(res.status, code, message);
  }
  return body;
}

export type SendResult =
  | { status: "sent"; messageIds: string[] }
  | { status: "queued"; pendingNoteId: string; reason: "reply_window_closed" };

type Recipient = { userId: string; windowOpen: boolean };

/** Allowlist + user row + 24h window check, shared by every send. */
async function checkRecipient(toWaId: string): Promise<Recipient> {
  if (!isAllowedWaId(toWaId, env.ALLOWED_WA_IDS)) {
    throw new Error(`Refusing to send to non-allowlisted recipient ${maskWaId(toWaId)}`);
  }
  const [user] = await getDb()
    .select({ id: users.id, lastInboundAt: users.lastInboundAt })
    .from(users)
    .where(eq(users.waId, toWaId))
    .limit(1);
  if (!user) throw new Error(`No user row for recipient ${maskWaId(toWaId)}`);
  return { userId: user.id, windowOpen: isWithinReplyWindow(user.lastInboundAt, new Date()) };
}

async function queueAsPendingNote(userId: string, toWaId: string, body: string): Promise<SendResult> {
  const [note] = await getDb()
    .insert(pendingNotes)
    .values({ userId, text: body.trim() })
    .returning({ id: pendingNotes.id });
  console.warn("[whatsapp] reply window closed; stored as pending note", {
    to: maskWaId(toWaId),
    pendingNoteId: note.id,
  });
  return { status: "queued", pendingNoteId: note.id, reason: "reply_window_closed" };
}

async function postText(toWaId: string, chunk: string): Promise<string | null> {
  const res = (await postMessages({
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: toWaId,
    type: "text",
    text: { body: chunk, preview_url: false },
  })) as { messages?: { id?: string }[] } | null;
  return res?.messages?.[0]?.id ?? null;
}

/**
 * Sends a text reply. Never sends outside the 24h window: if the user's last
 * inbound message is older than 23h50m the text is stored in `pending_notes`
 * instead, to be appended to their next reply.
 */
export async function sendText(toWaId: string, body: string): Promise<SendResult> {
  const chunks = splitMessage(body);
  if (chunks.length === 0) throw new Error("Refusing to send an empty message");
  const recipient = await checkRecipient(toWaId);
  if (!recipient.windowOpen) return queueAsPendingNote(recipient.userId, toWaId, body);

  const messageIds: string[] = [];
  for (const chunk of chunks) {
    const id = await postText(toWaId, chunk);
    if (id) messageIds.push(id);
  }
  return { status: "sent", messageIds };
}

/** Interactive message limits (Meta "Interactive reply buttons messages"). */
export const MAX_BUTTON_BODY_LENGTH = 1024;
export type ReplyButton = { id: string; title: string };

/** Validates and shortens buttons: 1–3, titles ≤ 20 chars at a word boundary and unique, ids ≤ 256. */
export function prepareButtons(buttons: readonly ReplyButton[]): ReplyButton[] {
  if (buttons.length < 1 || buttons.length > MAX_BUTTONS) throw new Error(`Need 1 to ${MAX_BUTTONS} buttons`);
  const out = buttons.map((b) => ({ id: b.id, title: shortenButtonTitle(b.title) }));
  if (out.some((b) => !b.id || b.id.length > 256 || !b.title)) throw new Error("Invalid button id or title");
  if (new Set(out.map((b) => b.title)).size !== out.length) throw new Error("Button titles must be unique");
  return out;
}

/**
 * Sends reply buttons (type "interactive", interactive.type "button"). Same
 * 24h guard as sendText. A body over 1024 chars is split: the leading parts go
 * as plain text, the last part carries the buttons. Returns all message ids.
 */
export async function sendButtons(toWaId: string, bodyText: string, buttons: readonly ReplyButton[]): Promise<SendResult> {
  const prepared = prepareButtons(buttons);
  const chunks = splitMessage(bodyText, MAX_BUTTON_BODY_LENGTH);
  if (chunks.length === 0) throw new Error("Refusing to send an empty message");
  const recipient = await checkRecipient(toWaId);
  if (!recipient.windowOpen) return queueAsPendingNote(recipient.userId, toWaId, bodyText);

  const messageIds: string[] = [];
  for (const chunk of chunks.slice(0, -1)) {
    const id = await postText(toWaId, chunk);
    if (id) messageIds.push(id);
  }
  const res = (await postMessages({
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: toWaId,
    type: "interactive",
    interactive: {
      type: "button",
      body: { text: chunks[chunks.length - 1] },
      action: { buttons: prepared.map((b) => ({ type: "reply", reply: { id: b.id, title: b.title } })) },
    },
  })) as { messages?: { id?: string }[] } | null;
  const id = res?.messages?.[0]?.id;
  if (id) messageIds.push(id);
  return { status: "sent", messageIds };
}

export type AskResult = { questionId: string; status: "sent" | "cancelled"; messageIds: string[] };

/**
 * Opens the question (superseding any open one), then sends it: ≤3 options as
 * reply buttons, more as a numbered list, none as a free-text question. Saves
 * the sent message ids on the question. If the 24h guard queues it instead, or
 * the send fails, the question is cancelled — never left open unseen.
 * Pending notes are not added here: the caller delivers them with the reply.
 */
export async function askQuestion(userId: string, waId: string, spec: QuestionSpec): Promise<AskResult> {
  const question = await openQuestion(userId, spec);
  const rendered = renderQuestion(question.id, question.question, question.options);

  let result: SendResult;
  try {
    result =
      rendered.mode === "buttons"
        ? await sendButtons(waId, rendered.body, rendered.buttons)
        : await sendText(waId, rendered.body);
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

/** sendText by user id (for background jobs that only know the user id). */
export async function sendTextToUser(userId: string, body: string): Promise<SendResult> {
  const [user] = await getDb().select({ waId: users.waId }).from(users).where(eq(users.id, userId)).limit(1);
  if (!user) throw new Error("No user row for reply");
  return sendText(user.waId, body);
}

/** Marks an inbound message as read (blue ticks). */
export async function markAsRead(waMessageId: string): Promise<void> {
  await postMessages({ messaging_product: "whatsapp", status: "read", message_id: waMessageId });
}

/**
 * Returns `text` plus up to 3 undelivered pending notes (oldest first) under a
 * "—" line, and marks those notes delivered. Use for every reply.
 *
 * Claiming is a single UPDATE … RETURNING so two concurrent callers can never
 * both deliver the same note.
 */
export async function appendPendingNotes(userId: string, text: string): Promise<string> {
  return formatWithPendingNotes(text, await claimPendingNotes(userId));
}

/**
 * Claims up to 3 undelivered pending notes (oldest first) and marks them
 * delivered. For replies that are only a question, where the notes go in a
 * text message before it.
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
