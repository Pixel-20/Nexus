import { and, asc, eq, gt } from "drizzle-orm";
import { NonRetriableError } from "inngest";
import { CalendarDisconnectedError } from "@/lib/calendar/client";
import { getDb } from "@/lib/db/client";
import { googleConnections, reminders } from "@/lib/db/schema";
import { appendPendingNotes, sendTextToUser } from "@/lib/messaging/send";
import { calendarConnected, inngest } from "../client";
import { deserializeReminder, scheduleReminder, serializeReminder } from "./calendar-shared";

export function connectedReply(email: string | null, added: number): string {
  const linked = `Calendar linked ✅ (${email ?? "Google account"}).`;
  return added > 0 ? `${linked} Added ${added} pending reminder(s).` : linked;
}

/** After a (re)connect: puts every future pending_calendar reminder on the calendar. */
export const flushPendingReminders = inngest.createFunction(
  {
    id: "flush-pending-reminders",
    triggers: [calendarConnected],
    concurrency: { key: "event.data.userId", limit: 1 },
    retries: 3,
  },
  async ({ event, step }) => {
    const { userId } = event.data;

    const loaded = await step.run("load-pending", async () => {
      const db = getDb();
      const [conn] = await db
        .select({ email: googleConnections.googleEmail })
        .from(googleConnections)
        .where(eq(googleConnections.userId, userId))
        .limit(1);
      const rows = await db
        .select()
        .from(reminders)
        .where(
          and(
            eq(reminders.userId, userId),
            eq(reminders.status, "pending_calendar"),
            gt(reminders.startAt, new Date()),
          ),
        )
        .orderBy(asc(reminders.startAt));
      return { email: conn?.email ?? null, pending: rows.map(serializeReminder) };
    });

    let added = 0;
    for (const reminder of loaded.pending) {
      const result = await step.run(`create-event-${reminder.id}`, async () => {
        try {
          await scheduleReminder(userId, deserializeReminder(reminder));
          return "added" as const;
        } catch (err) {
          if (err instanceof CalendarDisconnectedError) return "disconnected" as const;
          // Google rejected this one reminder (row already marked failed): don't block the rest.
          if (err instanceof NonRetriableError) return "failed" as const;
          throw err;
        }
      });
      if (result === "disconnected") break; // revoked again already; reminders stay pending
      if (result === "added") added++;
    }

    const text = await step.run("compose-reply", () => appendPendingNotes(userId, connectedReply(loaded.email, added)));
    await step.run("send-reply", () => sendTextToUser(userId, text));
    return { added };
  },
);
