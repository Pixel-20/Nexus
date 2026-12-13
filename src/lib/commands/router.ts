import { eq } from "drizzle-orm";
import { CalendarDisconnectedError, describeGoogleError, getAccessToken, revoke } from "@/lib/calendar/client";
import { createConnectToken } from "@/lib/calendar/connect-tokens";
import { createReminderForItem, itemReminderReply, latestRemindableItem } from "@/lib/calendar/item-reminder";
import { formatDate, formatReminderTime } from "@/lib/calendar/event";
import { connectUrl } from "@/lib/calendar/oauth";
import { getDb } from "@/lib/db/client";
import { googleConnections, reminders, users } from "@/lib/db/schema";
import { env } from "@/lib/env";

/** Fixed WhatsApp commands, matched before any other processing. */

const COMMANDS = {
  "connect calendar": "connect_calendar",
  "calendar status": "calendar_status",
  "disconnect calendar": "disconnect_calendar",
  "test reminder": "test_reminder",
  remind: "remind",
  help: "help",
} as const;

export type CommandName = (typeof COMMANDS)[keyof typeof COMMANDS];

export type CommandResult = {
  reply: string;
  /** Set when a reminder row was created; the caller emits "reminder/created" after replying. */
  reminderCreatedId?: string;
};

export const TEST_REMINDER_TITLE = "Nexus test reminder";
const TEST_REMINDER_DELAY_MS = 3 * 60 * 1000;

export const HELP_TEXT = [
  "Commands:",
  "• connect calendar — link your Google Calendar",
  "• calendar status — show which account is linked",
  "• disconnect calendar — unlink it",
  "• test reminder — add a test event 3 minutes from now",
  "• help — this list",
  "",
  "Tap a button or reply with a number to answer my questions · skip — drop my question · remind — add the last date I found",
].join("\n");

export const NOTHING_TO_REMIND_REPLY = "Nothing to remind — tell me what and when.";

/** Case-insensitive exact match after trimming and collapsing whitespace. */
export function parseCommand(text: string | null | undefined): CommandName | null {
  if (!text) return null;
  const normalized = text.trim().replace(/\s+/g, " ").toLowerCase();
  return Object.hasOwn(COMMANDS, normalized) ? COMMANDS[normalized as keyof typeof COMMANDS] : null;
}

export function connectCalendarReply(url: string): string {
  return `Tap to connect Google Calendar (valid 10 min):\n${url}\nIf Google shows 'disallowed_useragent', open the link in Chrome.`;
}

export const CALENDAR_DISCONNECTED_TEXT = "⚠️ Your Google Calendar got disconnected.";

/** Reply for "calendar status" when Google rejected the stored grant: the notice plus a fresh connect link. */
export function disconnectedStatusReply(url: string): string {
  return `${CALENDAR_DISCONNECTED_TEXT}\n${connectCalendarReply(url)}`;
}

async function userTimezone(userId: string): Promise<string> {
  const [user] = await getDb().select({ timezone: users.timezone }).from(users).where(eq(users.id, userId)).limit(1);
  return user?.timezone ?? env.DEFAULT_TIMEZONE;
}

export async function runCommand(command: CommandName, ctx: { userId: string }): Promise<CommandResult> {
  const { userId } = ctx;
  const db = getDb();

  switch (command) {
    case "connect_calendar": {
      const token = await createConnectToken(userId);
      return { reply: connectCalendarReply(connectUrl(token)) };
    }

    case "calendar_status": {
      const [conn] = await db
        .select({
          status: googleConnections.status,
          email: googleConnections.googleEmail,
          connectedAt: googleConnections.connectedAt,
        })
        .from(googleConnections)
        .where(eq(googleConnections.userId, userId))
        .limit(1);
      if (!conn || conn.status !== "active") return { reply: "Not connected. Send 'connect calendar'." };

      // Ask Google, not the cached access token: a revoked grant only shows up on refresh.
      // getAccessToken marks the connection revoked on invalid_grant.
      let unverified = false;
      try {
        await getAccessToken(userId, { forceRefresh: true });
      } catch (err) {
        if (err instanceof CalendarDisconnectedError) {
          const token = await createConnectToken(userId);
          return { reply: disconnectedStatusReply(connectUrl(token)) };
        }
        // Transient failure (network, Google 5xx): report what we know, flagged as unverified.
        console.warn(`calendar status: token refresh failed: ${describeGoogleError(err)}`);
        unverified = true;
      }

      const since = formatDate(conn.connectedAt, await userTimezone(userId));
      const note = unverified ? " (couldn't reach Google to verify just now)" : "";
      return { reply: `Connected as ${conn.email ?? "(unknown email)"} since ${since}${note}` };
    }

    case "disconnect_calendar": {
      const existed = await revoke(userId);
      return {
        reply: existed ? "Disconnected. Your existing calendar events stay." : "Google Calendar isn't connected.",
      };
    }

    case "test_reminder": {
      const timezone = await userTimezone(userId);
      const startAt = new Date(Date.now() + TEST_REMINDER_DELAY_MS);
      const [row] = await db
        .insert(reminders)
        .values({ userId, title: TEST_REMINDER_TITLE, startAt, allDay: false, timezone, status: "pending_calendar" })
        .returning({ id: reminders.id });
      return {
        reply: `Test reminder saved for ${formatReminderTime(startAt, timezone, false)}. Adding it to Google Calendar…`,
        reminderCreatedId: row.id,
      };
    }

    case "remind": {
      // For when the offer_reminder question expired or was skipped.
      const itemId = await latestRemindableItem(userId);
      if (!itemId) return { reply: NOTHING_TO_REMIND_REPLY };
      return itemReminderReply(await createReminderForItem(userId, itemId));
    }

    case "help":
      return { reply: HELP_TEXT };
  }
}
