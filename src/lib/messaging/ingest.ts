import { and, eq, sql } from "drizzle-orm";
import type { InboundEvent } from "@/lib/channels/types";
import { getDb } from "@/lib/db/client";
import { inboundMessages, users } from "@/lib/db/schema";
import { env } from "@/lib/env";
import { inngest, messageReceived } from "@/inngest/client";
import { envAllowLists, isAllowedSender, maskId } from "./allowlist";

export type IngestOutcome = "queued" | "requeued" | "duplicate" | "not_allowlisted";

/** What inbound_messages.raw holds: the normalized event (read by process-message) and the platform's original payload. */
export type InboundRaw = { event: InboundEvent; original: unknown };

/**
 * Persists one normalized inbound event and hands it to Inngest.
 * Idempotent per external_message_id, so platform retries are safe. Throws
 * only on infrastructure failure (DB / Inngest), in which case the caller
 * should let the platform retry.
 */
export async function ingestEvent(event: InboundEvent, original: unknown): Promise<IngestOutcome> {
  if (!isAllowedSender(event.channel, event.externalUserId, envAllowLists())) {
    console.info(`[${event.channel}] ignored non-allowlisted sender`, { from: maskId(event.externalUserId) });
    return "not_allowlisted";
  }

  const db = getDb();
  // WhatsApp's 24h window starts at the user's message, so we record its own
  // time (already clamped to now) and never move last_inbound_at backwards on a late retry.
  const sentAt = new Date(event.sentAt);

  const [user] = await db
    .insert(users)
    .values({
      channel: event.channel,
      externalId: event.externalUserId,
      displayName: event.displayName,
      timezone: env.DEFAULT_TIMEZONE,
      lastInboundAt: Number.isNaN(sentAt.getTime()) ? new Date() : sentAt,
    })
    .onConflictDoUpdate({
      target: [users.channel, users.externalId],
      set: {
        displayName: sql`coalesce(excluded.display_name, ${users.displayName})`,
        lastInboundAt: sql`greatest(${users.lastInboundAt}, excluded.last_inbound_at)`,
      },
    })
    .returning({ id: users.id });

  const raw: InboundRaw = { event, original };
  const [inserted] = await db
    .insert(inboundMessages)
    .values({
      externalMessageId: event.externalMessageId,
      userId: user.id,
      type: event.type,
      raw,
    })
    .onConflictDoNothing({ target: inboundMessages.externalMessageId })
    .returning({ id: inboundMessages.id });

  if (inserted) {
    await sendReceivedEvent(inserted.id, user.id);
    return "queued";
  }

  // A platform retry. Normally skip — but if the earlier attempt stored the row and
  // then failed to reach Inngest, the row is still "received": send again.
  // The deterministic event id makes Inngest drop the duplicate if the first send did land.
  const [existing] = await db
    .select({ id: inboundMessages.id, status: inboundMessages.status })
    .from(inboundMessages)
    .where(and(eq(inboundMessages.externalMessageId, event.externalMessageId), eq(inboundMessages.userId, user.id)))
    .limit(1);
  if (existing?.status === "received") {
    await sendReceivedEvent(existing.id, user.id);
    return "requeued";
  }
  return "duplicate";
}

async function sendReceivedEvent(inboundMessageId: string, userId: string): Promise<void> {
  await inngest.send(messageReceived.create({ inboundMessageId, userId }, { id: `inbound-${inboundMessageId}` }));
}
