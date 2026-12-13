import { and, eq, inArray, sql } from "drizzle-orm";
import { CalendarDisconnectedError } from "@/lib/calendar/client";
import { createConnectToken } from "@/lib/calendar/connect-tokens";
import { formatReminderTime } from "@/lib/calendar/event";
import { connectUrl } from "@/lib/calendar/oauth";
import { getDb } from "@/lib/db/client";
import { googleConnections, reminders } from "@/lib/db/schema";
import { appendPendingNotes, sendTextToUser } from "@/lib/whatsapp/client";
import { inngest, reminderCreated } from "../client";
import { calendarNotConnectedReply, deserializeReminder, scheduleReminder, serializeReminder } from "./calendar-shared";

export const createCalendarEvent = inngest.createFunction(
  {
    id: "create-calendar-event",
    triggers: [reminderCreated],
    retries: 4,
    onFailure: async ({ event, error, step }) => {
      const { reminderId, userId } = event.data.event.data;
      const title = await step.run("mark-failed", async () => {
        const [row] = await getDb()
          .update(reminders)
          .set({ status: "failed", lastError: sql`coalesce(${reminders.lastError}, ${error.message.slice(0, 1000)})` })
          // Not "scheduled" (the event exists; only the confirmation failed) or "cancelled".
          // (A Google 400 has already set "failed" with Google's message; keep that.)
          .where(and(eq(reminders.id, reminderId), eq(reminders.userId, userId), inArray(reminders.status, ["pending_calendar", "failed"])))
          .returning({ title: reminders.title });
        return row?.title ?? null;
      });
      if (!title) return;
      const text = await step.run("compose-failure", () =>
        appendPendingNotes(userId, `⚠️ I couldn't add '${title}' to Google Calendar.`),
      );
      await step.run("send-failure", () => sendTextToUser(userId, text));
    },
  },
  async ({ event, step }) => {
    const { reminderId, userId } = event.data;

    const reminder = await step.run("load-reminder", async () => {
      const [row] = await getDb()
        .select()
        .from(reminders)
        .where(and(eq(reminders.id, reminderId), eq(reminders.userId, userId)))
        .limit(1);
      if (!row || row.status !== "pending_calendar") return null;
      return serializeReminder(row);
    });
    if (!reminder) return { skipped: true };

    // Disconnected is an expected outcome, not a failure: return it instead of
    // throwing so Inngest does not retry.
    const outcome = await step.run("create-event", async () => {
      try {
        return { eventId: await scheduleReminder(userId, deserializeReminder(reminder)) };
      } catch (err) {
        if (err instanceof CalendarDisconnectedError) return { disconnected: true as const };
        throw err;
      }
    });

    if ("disconnected" in outcome) {
      const text = await step.run("compose-disconnected", async () => {
        const [conn] = await getDb()
          .select({ userId: googleConnections.userId })
          .from(googleConnections)
          .where(eq(googleConnections.userId, userId))
          .limit(1);
        const token = await createConnectToken(userId);
        return appendPendingNotes(userId, calendarNotConnectedReply(reminder.title, connectUrl(token), Boolean(conn)));
      });
      await step.run("send-disconnected", () => sendTextToUser(userId, text));
      return { disconnected: true };
    }

    const when = formatReminderTime(new Date(reminder.startAt), reminder.timezone, reminder.allDay);
    const text = await step.run("compose-added", () =>
      appendPendingNotes(userId, `📅 Added: *${reminder.title}* — ${when}`),
    );
    await step.run("send-added", () => sendTextToUser(userId, text));
    return { eventId: outcome.eventId };
  },
);
