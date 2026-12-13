import { and, eq, gt, isNull, notExists } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { RetryAfterError } from "inngest";
import { retryAfterMs } from "@/lib/ai/rate-limit";
import { getDb } from "@/lib/db/client";
import { inboundMessages } from "@/lib/db/schema";
import { sendText } from "./send";

/**
 * "⏳ I'm a bit busy" notice: when the AI limiter (or a Gemini 429/503)
 * delays a message, the user hears about it once, with no AI call. At most
 * one notice per message (inbound_messages.notified_wait_at, so step retries
 * never repeat it) and per user per minute (a burst of messages gets one).
 */

export const WAIT_NOTICE_INTERVAL_MS = 60_000;

export function waitNoticeText(seconds: number): string {
  return `⏳ I'm a bit busy right now — I'll reply in about ${seconds} seconds.`;
}

/** Whole seconds the retry waits (at least 1), from the RetryAfterError. */
export function waitSeconds(err: RetryAfterError, now: Date = new Date()): number {
  return Math.max(1, Math.ceil(retryAfterMs(err, now) / 1000));
}

const recent = alias(inboundMessages, "recent_notice");

/**
 * Marks this message as notified, in one conditional UPDATE: only if it
 * wasn't already, and no message of the user's got a notice in the last
 * minute. True when this call claimed it (so the caller sends the notice).
 */
export async function claimWaitNotice(userId: string, inboundMessageId: string, now: Date = new Date()): Promise<boolean> {
  const db = getDb();
  const rows = await db
    .update(inboundMessages)
    .set({ notifiedWaitAt: now })
    .where(
      and(
        eq(inboundMessages.id, inboundMessageId),
        eq(inboundMessages.userId, userId),
        isNull(inboundMessages.notifiedWaitAt),
        notExists(
          db
            .select({ id: recent.id })
            .from(recent)
            .where(and(eq(recent.userId, userId), gt(recent.notifiedWaitAt, new Date(now.getTime() - WAIT_NOTICE_INTERVAL_MS)))),
        ),
      ),
    )
    .returning({ id: inboundMessages.id });
  return rows.length > 0;
}

/**
 * Sends the notice for this message if it may (see claimWaitNotice). Best
 * effort: it never throws, so the caller can rethrow the original
 * RetryAfterError and the step is retried as planned. Logs ids and seconds only.
 */
export async function sendWaitNotice(
  userId: string,
  inboundMessageId: string,
  err: RetryAfterError,
  now: Date = new Date(),
): Promise<boolean> {
  try {
    if (!(await claimWaitNotice(userId, inboundMessageId, now))) return false;
    const seconds = waitSeconds(err, now);
    // Only worth sending now: outside a reply window it is dropped, never queued as a pending note.
    const result = await sendText(userId, waitNoticeText(seconds), { queueIfClosed: false });
    console.info("[wait-notice] sent", { inboundMessageId, seconds, status: result.status });
    return result.status === "sent";
  } catch (e) {
    console.warn("[wait-notice] failed (ignored)", { inboundMessageId, error: (e as Error)?.name });
    return false;
  }
}
