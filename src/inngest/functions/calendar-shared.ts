import { and, eq } from "drizzle-orm";
import { NonRetriableError } from "inngest";
import { CalendarApiError, createEvent } from "@/lib/calendar/client";
import type { ReminderForEvent } from "@/lib/calendar/event";
import { getDb } from "@/lib/db/client";
import { reminders } from "@/lib/db/schema";

/**
 * Reply when a reminder can't be added because there is no usable Google
 * connection. A user who never connected gets a first-time connect link, not
 * a "disconnected" warning. Either way the reminder stays pending and is added
 * on (re)connect by flush-pending-reminders.
 */
export function calendarNotConnectedReply(title: string, url: string, hadConnection: boolean): string {
  return hadConnection
    ? `⚠️ Google Calendar is disconnected. I saved '${title}' and will add it once you reconnect (10 min link): ${url}`
    : `📅 To add '${title}' to your calendar, connect Google Calendar first (10 min link): ${url}\nI'll add it as soon as you're connected.`;
}

/** Step outputs are JSON, so dates travel as ISO strings. */
export type SerializedReminder = Omit<ReminderForEvent, "startAt"> & { startAt: string };

export function serializeReminder(r: ReminderForEvent): SerializedReminder {
  return { id: r.id, title: r.title, notes: r.notes, startAt: r.startAt.toISOString(), allDay: r.allDay, timezone: r.timezone };
}

export function deserializeReminder(r: SerializedReminder): ReminderForEvent {
  return { ...r, startAt: new Date(r.startAt) };
}

/**
 * Creates the Calendar event (idempotent per reminder id) and marks the row
 * scheduled. Throws CalendarDisconnectedError when the connection is gone.
 * A 400 from Google will not fix itself, so it is recorded and not retried.
 */
export async function scheduleReminder(userId: string, reminder: ReminderForEvent): Promise<string> {
  let eventId: string;
  try {
    eventId = await createEvent(userId, reminder);
  } catch (err) {
    if (err instanceof CalendarApiError && err.httpStatus === 400) {
      await getDb()
        .update(reminders)
        .set({ status: "failed", lastError: err.message.slice(0, 1000) })
        .where(and(eq(reminders.id, reminder.id), eq(reminders.userId, userId)));
      throw new NonRetriableError(err.message);
    }
    throw err;
  }

  await getDb()
    .update(reminders)
    .set({ status: "scheduled", googleEventId: eventId, lastError: null })
    .where(and(eq(reminders.id, reminder.id), eq(reminders.userId, userId)));
  return eventId;
}
