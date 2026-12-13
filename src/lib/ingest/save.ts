import { and, eq } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { items } from "@/lib/db/schema";
import type { ItemDraft } from "./item";

/**
 * Inserts the item (embedding stays null until Phase 6). Idempotent per
 * inbound message (external_message_id): if a retried step already inserted it, returns that row.
 * (process-message runs with concurrency 1 per user, so check-then-insert is safe.)
 */
export async function saveItem(userId: string, externalMessageId: string, draft: ItemDraft): Promise<{ itemId: string }> {
  const db = getDb();
  const [existing] = await db
    .select({ id: items.id })
    .from(items)
    .where(and(eq(items.userId, userId), eq(items.externalMessageId, externalMessageId)))
    .limit(1);
  if (existing) return { itemId: existing.id };

  const [row] = await db
    .insert(items)
    .values({
      userId,
      externalMessageId,
      sourceType: draft.sourceType,
      sourceUrl: draft.sourceUrl,
      title: draft.title,
      summary: draft.summary,
      contentText: draft.contentText,
      topic: draft.topic,
      contentKind: draft.contentKind,
      priority: draft.priority,
      entities: draft.entities,
      actionItems: draft.actionItems,
      suggestedReminders: draft.suggestedReminders,
    })
    .returning({ id: items.id });
  return { itemId: row.id };
}
