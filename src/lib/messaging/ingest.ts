import { and, eq, sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { inboundMessages, users } from "@/lib/db/schema";
import { env } from "@/lib/env";
import { inngest, messageReceived } from "@/inngest/client";
import { isAllowedWaId, maskWaId } from "./allowlist";
import { type InboundMessage, messageTime, toInboundType } from "./types";

export type IngestOutcome = "queued" | "requeued" | "duplicate" | "not_allowlisted";

/**
 * Persists one inbound message and hands it to Inngest.
 * Idempotent per `wa_message_id`, so Meta retries are safe. Throws only on
 * infrastructure failure (DB / Inngest), in which case the caller should let
 * Meta retry.
 */
export async function ingestMessage(message: InboundMessage, displayName: string | null): Promise<IngestOutcome> {
  if (!isAllowedWaId(message.from, env.ALLOWED_WA_IDS)) {
    console.info("[whatsapp] ignored non-allowlisted sender", { from: maskWaId(message.from) });
    return "not_allowlisted";
  }

  const db = getDb();
  // The 24h window starts at the user's message, so we record Meta's timestamp
  // (clamped to now) and never move last_inbound_at backwards on a late retry.
  const sentAt = messageTime(message.timestamp, new Date());

  const [user] = await db
    .insert(users)
    .values({
      waId: message.from,
      displayName,
      timezone: env.DEFAULT_TIMEZONE,
      lastInboundAt: sentAt,
    })
    .onConflictDoUpdate({
      target: users.waId,
      set: {
        displayName: sql`coalesce(excluded.display_name, ${users.displayName})`,
        lastInboundAt: sql`greatest(${users.lastInboundAt}, excluded.last_inbound_at)`,
      },
    })
    .returning({ id: users.id });

  const [inserted] = await db
    .insert(inboundMessages)
    .values({
      waMessageId: message.id,
      userId: user.id,
      type: toInboundType(message.type),
      raw: message,
    })
    .onConflictDoNothing({ target: inboundMessages.waMessageId })
    .returning({ id: inboundMessages.id });

  if (inserted) {
    await sendReceivedEvent(inserted.id, user.id);
    return "queued";
  }

  // Meta retry. Normally skip — but if the earlier attempt stored the row and
  // then failed to reach Inngest, the row is still "received": send again.
  // The deterministic event id makes Inngest drop the duplicate if the first send did land.
  const [existing] = await db
    .select({ id: inboundMessages.id, status: inboundMessages.status })
    .from(inboundMessages)
    .where(and(eq(inboundMessages.waMessageId, message.id), eq(inboundMessages.userId, user.id)))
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
