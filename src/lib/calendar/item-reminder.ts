import { and, desc, eq, gt, isNotNull, ne, notExists } from "drizzle-orm";
import { futureReminderOrNull } from "@/lib/ai/understand";
import { getDb } from "@/lib/db/client";
import { items, reminders, users } from "@/lib/db/schema";
import { env } from "@/lib/env";
import { formatReminderTime } from "./event";

export type ItemReminderResult =
  | { status: "created" | "exists"; reminderId: string; reminderStatus: string; title: string; when: string }
  | { status: "no_item" | "no_date" | "past" };

/**
 * Creates a pending_calendar reminder from the item's suggested_reminder.
 * Idempotent: if the item already has a (non-cancelled) reminder, returns it.
 * The caller emits reminder/created; create-calendar-event handles a missing
 * or disconnected calendar (connect link, reminder kept pending).
 */
export async function createReminderForItem(userId: string, itemId: string, now: Date = new Date()): Promise<ItemReminderResult> {
  const db = getDb();
  const [item] = await db
    .select({ suggestedReminder: items.suggestedReminder, timezone: users.timezone })
    .from(items)
    .innerJoin(users, eq(users.id, items.userId))
    .where(and(eq(items.id, itemId), eq(items.userId, userId), eq(items.status, "active")))
    .limit(1);
  if (!item) return { status: "no_item" };
  if (!item.suggestedReminder) return { status: "no_date" };

  const timezone = item.timezone || env.DEFAULT_TIMEZONE;
  const describe = (r: { title: string; startAt: Date; allDay: boolean }) => ({
    title: r.title,
    when: formatReminderTime(r.startAt, timezone, r.allDay),
  });

  const [existing] = await db
    .select({ id: reminders.id, status: reminders.status, title: reminders.title, startAt: reminders.startAt, allDay: reminders.allDay })
    .from(reminders)
    .where(and(eq(reminders.itemId, itemId), eq(reminders.userId, userId), ne(reminders.status, "cancelled")))
    .limit(1);
  if (existing) return { status: "exists", reminderId: existing.id, reminderStatus: existing.status, ...describe(existing) };

  const suggested = futureReminderOrNull(item.suggestedReminder, now, timezone);
  if (!suggested) return { status: "past" };

  const startAt = new Date(suggested.startAt);
  const [row] = await db
    .insert(reminders)
    .values({ userId, itemId, title: suggested.title, startAt, allDay: suggested.allDay, timezone, status: "pending_calendar" })
    .returning({ id: reminders.id, status: reminders.status });
  return { status: "created", reminderId: row.id, reminderStatus: row.status, ...describe({ ...suggested, startAt }) };
}

/** The user's latest active item from the last 24h with a suggested date and no reminder yet. */
export async function latestRemindableItem(userId: string, now: Date = new Date()): Promise<string | null> {
  const db = getDb();
  const rows = await db
    .select({ id: items.id, suggestedReminder: items.suggestedReminder, timezone: users.timezone })
    .from(items)
    .innerJoin(users, eq(users.id, items.userId))
    .where(
      and(
        eq(items.userId, userId),
        eq(items.status, "active"),
        isNotNull(items.suggestedReminder),
        gt(items.createdAt, new Date(now.getTime() - 24 * 60 * 60 * 1000)),
        notExists(
          db
            .select({ id: reminders.id })
            .from(reminders)
            .where(and(eq(reminders.itemId, items.id), eq(reminders.userId, userId), ne(reminders.status, "cancelled"))),
        ),
      ),
    )
    .orderBy(desc(items.createdAt))
    .limit(5);
  const found = rows.find((r) => futureReminderOrNull(r.suggestedReminder, now, r.timezone || env.DEFAULT_TIMEZONE));
  return found?.id ?? null;
}

/** Reply + whether to emit reminder/created, for an ItemReminderResult. */
export function itemReminderReply(result: ItemReminderResult): { reply: string; reminderCreatedId?: string } {
  switch (result.status) {
    case "created":
      return { reply: `Adding *${result.title}* (${result.when}) to Google Calendar…`, reminderCreatedId: result.reminderId };
    case "exists":
      // Still pending (e.g. a retried step): emitting again is safe, the event id dedupes.
      if (result.reminderStatus === "pending_calendar") {
        return { reply: `Adding *${result.title}* (${result.when}) to Google Calendar…`, reminderCreatedId: result.reminderId };
      }
      if (result.reminderStatus === "failed") return { reply: `I already tried to add *${result.title}*, but Google Calendar refused it.` };
      return { reply: `*${result.title}* is already on your calendar (${result.when}).` };
    case "past":
      return { reply: "That date has already passed, so I didn't add it." };
    case "no_item":
    case "no_date":
      return { reply: "I couldn't find that date any more." };
  }
}
