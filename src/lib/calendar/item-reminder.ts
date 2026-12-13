import { and, desc, eq, gt, inArray, ne, sql } from "drizzle-orm";
import { futureReminderOrNull, sameDate } from "@/lib/ai/understand";
import { getDb } from "@/lib/db/client";
import { items, MAX_SUGGESTED_REMINDERS, reminders, type SuggestedReminder, users } from "@/lib/db/schema";
import { env } from "@/lib/env";
import { formatReminderTime } from "./event";

/** What happened to one date. */
export type DateReminderResult =
  | { status: "created" | "exists"; reminderId: string; reminderStatus: string; title: string; when: string }
  | { status: "past"; title: string; when: string };

export type ItemRemindersResult = { status: "no_item" | "no_date" } | { status: "ok"; dates: DateReminderResult[] };

type ExistingReminder = { id: string; status: string; title: string; startAt: Date; allDay: boolean };

/** A non-cancelled reminder row for this date of the item: same title, same start, same all-day flag. */
export function findReminderFor(existing: readonly ExistingReminder[], date: SuggestedReminder): ExistingReminder | undefined {
  return existing.find(
    (e) => e.title === date.title && sameDate({ startAt: e.startAt.toISOString(), allDay: e.allDay }, date),
  );
}

/**
 * Creates one pending_calendar reminder per chosen date of the item, each
 * with its own title, linked by item_id. Idempotent per date: a date that
 * already has a (non-cancelled) reminder returns it instead, so a retried
 * step or a second "remind" never adds it twice. Past dates are skipped. The
 * caller emits reminder/created for each id; create-calendar-event handles a
 * missing or disconnected calendar (connect link, reminder kept pending).
 */
export async function createRemindersForItem(
  userId: string,
  itemId: string,
  chosen: readonly SuggestedReminder[],
  now: Date = new Date(),
): Promise<ItemRemindersResult> {
  const db = getDb();
  const [item] = await db
    .select({ id: items.id, timezone: users.timezone })
    .from(items)
    .innerJoin(users, eq(users.id, items.userId))
    .where(and(eq(items.id, itemId), eq(items.userId, userId), eq(items.status, "active")))
    .limit(1);
  if (!item) return { status: "no_item" };
  const dates = chosen.slice(0, MAX_SUGGESTED_REMINDERS);
  if (dates.length === 0) return { status: "no_date" };

  const timezone = item.timezone || env.DEFAULT_TIMEZONE;
  const when = (startAt: Date, allDay: boolean) => formatReminderTime(startAt, timezone, allDay);

  const existing = await db
    .select({ id: reminders.id, status: reminders.status, title: reminders.title, startAt: reminders.startAt, allDay: reminders.allDay })
    .from(reminders)
    .where(and(eq(reminders.itemId, itemId), eq(reminders.userId, userId), ne(reminders.status, "cancelled")));

  const results: DateReminderResult[] = [];
  for (const date of dates) {
    const found = findReminderFor(existing, date);
    if (found) {
      results.push({ status: "exists", reminderId: found.id, reminderStatus: found.status, title: found.title, when: when(found.startAt, found.allDay) });
      continue;
    }
    const future = futureReminderOrNull(date, now, timezone);
    if (!future) {
      results.push({ status: "past", title: date.title, when: when(new Date(date.startAt), date.allDay) });
      continue;
    }
    const startAt = new Date(future.startAt);
    const [row] = await db
      .insert(reminders)
      .values({ userId, itemId, title: future.title, startAt, allDay: future.allDay, timezone, status: "pending_calendar" })
      .returning({ id: reminders.id, status: reminders.status });
    existing.push({ id: row.id, status: row.status, title: future.title, startAt, allDay: future.allDay });
    results.push({ status: "created", reminderId: row.id, reminderStatus: row.status, title: future.title, when: when(startAt, future.allDay) });
  }
  return { status: "ok", dates: results };
}

/** An item's future dates that have no reminder yet. */
export function unaddedDates(
  dates: readonly SuggestedReminder[],
  existing: readonly ExistingReminder[],
  now: Date,
  timezone: string,
): SuggestedReminder[] {
  return dates.filter((d) => !findReminderFor(existing, d) && futureReminderOrNull(d, now, timezone));
}

/**
 * The user's latest active item from the last 24h with future dates not yet
 * on the calendar, and those dates ("remind" adds them all).
 */
export async function latestRemindableItem(
  userId: string,
  now: Date = new Date(),
): Promise<{ itemId: string; dates: SuggestedReminder[] } | null> {
  const db = getDb();
  const rows = await db
    .select({ id: items.id, suggestedReminders: items.suggestedReminders, timezone: users.timezone })
    .from(items)
    .innerJoin(users, eq(users.id, items.userId))
    .where(
      and(
        eq(items.userId, userId),
        eq(items.status, "active"),
        sql`jsonb_array_length(${items.suggestedReminders}) > 0`,
        gt(items.createdAt, new Date(now.getTime() - 24 * 60 * 60 * 1000)),
      ),
    )
    .orderBy(desc(items.createdAt))
    .limit(5);
  if (rows.length === 0) return null;

  const existing = await db
    .select({
      itemId: reminders.itemId,
      id: reminders.id,
      status: reminders.status,
      title: reminders.title,
      startAt: reminders.startAt,
      allDay: reminders.allDay,
    })
    .from(reminders)
    .where(
      and(
        eq(reminders.userId, userId),
        inArray(
          reminders.itemId,
          rows.map((r) => r.id),
        ),
        ne(reminders.status, "cancelled"),
      ),
    );

  for (const row of rows) {
    const dates = unaddedDates(
      row.suggestedReminders ?? [],
      existing.filter((e) => e.itemId === row.id),
      now,
      row.timezone || env.DEFAULT_TIMEZONE,
    );
    if (dates.length > 0) return { itemId: row.id, dates };
  }
  return null;
}

const NOT_FOUND_REPLY = "I couldn't find that date any more.";

/** "Adding …" for dates on their way to the calendar (created, or still pending after a retry). */
function isAdding(r: DateReminderResult): r is Extract<DateReminderResult, { reminderId: string }> {
  return r.status === "created" || (r.status === "exists" && r.reminderStatus === "pending_calendar");
}

/** The reply for one date that isn't being added now. */
function otherLine(r: DateReminderResult, single: boolean): string {
  if (r.status === "past") return single ? "That date has already passed, so I didn't add it." : `*${r.title}* (${r.when}) has already passed, so I didn't add it.`;
  if (r.status === "exists" && r.reminderStatus === "failed") return `I already tried to add *${r.title}*, but Google Calendar refused it.`;
  return `*${r.title}* is already on your calendar (${r.when}).`;
}

/**
 * Reply + the reminder ids to emit reminder/created for. Emitting again for a
 * reminder still pending (a retried step) is safe: the event id dedupes.
 */
export function itemRemindersReply(result: ItemRemindersResult): { reply: string; reminderCreatedIds?: string[] } {
  if (result.status !== "ok") return { reply: NOT_FOUND_REPLY };
  const adding = result.dates.filter(isAdding);
  const others = result.dates.filter((r) => !isAdding(r));
  const single = result.dates.length === 1;

  const lines: string[] = [];
  if (adding.length === 1) lines.push(`Adding *${adding[0].title}* (${adding[0].when}) to Google Calendar…`);
  if (adding.length > 1) {
    lines.push(`Adding ${adding.length} dates to Google Calendar…`, ...adding.map((r) => `• *${r.title}* — ${r.when}`));
  }
  lines.push(...others.map((r) => otherLine(r, single)));
  if (lines.length === 0) return { reply: NOT_FOUND_REPLY };

  const ids = adding.map((r) => r.reminderId);
  return ids.length > 0 ? { reply: lines.join("\n"), reminderCreatedIds: ids } : { reply: lines.join("\n") };
}
