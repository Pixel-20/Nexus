/**
 * Telegram bot setup helper. Reads .env.local; never prints the bot token.
 *
 *   npx tsx scripts/telegram.ts me            # getMe: bot username + id
 *   npx tsx scripts/telegram.ts my-id         # your Telegram user id (send /start to the bot first)
 *   npx tsx scripts/telegram.ts set-webhook   # APP_URL/api/telegram/webhook with TELEGRAM_WEBHOOK_SECRET
 *   npx tsx scripts/telegram.ts info          # getWebhookInfo
 *   npx tsx scripts/telegram.ts commands      # setMyCommands (the / menu)
 */
import { config } from "dotenv";

config({ path: ".env.local", quiet: true });

const API_BASE = "https://api.telegram.org";

function need(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is missing (expected in .env.local)`);
  return value;
}

/** Calls a Bot API method. Errors carry Telegram's description only, never the URL (it contains the token). */
async function call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/bot${need("TELEGRAM_BOT_TOKEN")}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    throw new Error(`${method}: network error (${(err as Error)?.name ?? "unknown"})`);
  }
  const body = (await res.json().catch(() => null)) as { ok?: boolean; result?: T; error_code?: number; description?: string } | null;
  if (body?.ok) return body.result as T;
  throw new Error(`${method} failed: ${body?.error_code ?? res.status} ${body?.description ?? "no description"}`);
}

type WebhookInfo = { url: string; pending_update_count: number; last_error_date?: number; last_error_message?: string };

async function printWebhookInfo(): Promise<void> {
  const info = await call<WebhookInfo>("getWebhookInfo");
  console.log("Webhook:");
  console.log(`  url: ${info.url || "(none)"}`);
  console.log(`  pending_update_count: ${info.pending_update_count}`);
  console.log(`  last_error_date: ${info.last_error_date ? new Date(info.last_error_date * 1000).toISOString() : "(none)"}`);
  console.log(`  last_error_message: ${info.last_error_message ?? "(none)"}`);
}

const COMMANDS = [
  { command: "help", description: "What I can do" },
  { command: "connect_calendar", description: "Link your Google Calendar" },
  { command: "calendar_status", description: "Which calendar is linked" },
  { command: "disconnect_calendar", description: "Unlink Google Calendar" },
  { command: "test_reminder", description: "Add a test event in 3 minutes" },
  { command: "remind", description: "Add the last dates I found" },
];

async function main(): Promise<void> {
  const command = process.argv[2];
  switch (command) {
    case "me": {
      const me = await call<{ id: number; username?: string; first_name: string }>("getMe");
      console.log(`Bot: @${me.username ?? "(no username)"} (${me.first_name}), id ${me.id}`);
      return;
    }

    case "my-id": {
      // getUpdates doesn't work while a webhook is set.
      await call("deleteWebhook");
      type Update = { message?: { chat: { type: string }; from?: { id: number; first_name?: string } } };
      const updates = await call<Update[]>("getUpdates", { allowed_updates: ["message"] });
      const seen = new Map<number, string>();
      for (const u of updates) {
        const from = u.message?.from;
        if (u.message?.chat.type === "private" && from) seen.set(from.id, from.first_name ?? "(no name)");
      }
      if (seen.size === 0) {
        console.log("No private messages yet. Open your bot in Telegram, send /start, then run this again.");
      } else {
        for (const [id, name] of seen) console.log(`${name}: ${id}`);
        console.log("Put the id(s) in ALLOWED_TELEGRAM_IDS (comma-separated).");
      }
      console.log("The webhook was removed for this: run 'set-webhook' again when you're done.");
      return;
    }

    case "set-webhook": {
      const url = `${need("APP_URL").replace(/\/+$/, "")}/api/telegram/webhook`;
      await call("setWebhook", {
        url,
        secret_token: need("TELEGRAM_WEBHOOK_SECRET"),
        allowed_updates: ["message", "callback_query"],
        drop_pending_updates: true,
      });
      console.log(`Webhook set to ${url}`);
      await printWebhookInfo();
      return;
    }

    case "info":
      await printWebhookInfo();
      return;

    case "commands":
      await call("setMyCommands", { commands: COMMANDS });
      console.log(`Set ${COMMANDS.length} commands: ${COMMANDS.map((c) => `/${c.command}`).join(" ")}`);
      return;

    default:
      console.log("Usage: npx tsx scripts/telegram.ts <me | my-id | set-webhook | info | commands>");
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : "failed");
  process.exit(1);
});
