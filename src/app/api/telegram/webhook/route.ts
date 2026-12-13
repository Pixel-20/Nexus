import type { NextRequest } from "next/server";
import { TELEGRAM_SECRET_HEADER, verifyTelegramSecret } from "@/lib/channels/telegram/verify";
import { toInboundEvent, updateSchema } from "@/lib/channels/telegram/types";
import { env } from "@/lib/env";
import { ingestEvent } from "@/lib/messaging/ingest";

// No `export const runtime`: next.config has cacheComponents enabled, which
// rejects that segment config (even "nodejs"). Node.js is already the only runtime.

const ok = () => new Response(null, { status: 200 });

/**
 * Telegram webhook (setWebhook with secret_token). Verify → persist minimally
 * → Inngest, and answer 200 fast: Telegram retries any non-2xx, so 200 also
 * for duplicates and for updates we skip (groups, unknown kinds).
 */
export async function POST(req: NextRequest) {
  if (env.CHANNEL !== "telegram") return new Response("Not found", { status: 404 });
  if (!verifyTelegramSecret(req.headers.get(TELEGRAM_SECRET_HEADER), env.TELEGRAM_WEBHOOK_SECRET)) {
    console.warn("[telegram] webhook secret check failed");
    return new Response("Unauthorized", { status: 401 });
  }

  let json: unknown;
  try {
    json = await req.json();
  } catch {
    console.warn("[telegram] webhook body is not JSON; ignoring");
    return ok();
  }

  const parsed = updateSchema.safeParse(json);
  if (!parsed.success) {
    console.warn("[telegram] update did not match schema; ignoring", {
      issues: parsed.error.issues.slice(0, 5).map((i) => ({ path: i.path.join("."), code: i.code })),
    });
    return ok();
  }

  const event = toInboundEvent(parsed.data);
  if (!event) return ok(); // group/channel chat or an update kind we don't handle

  try {
    await ingestEvent(event, parsed.data);
  } catch (err) {
    // DB or Inngest unavailable: a 500 makes Telegram retry later. Safe, because
    // ingestion is idempotent per external_message_id.
    const error = err instanceof Error ? `${err.name}: ${err.message.slice(0, 300)}` : "unknown error";
    console.error("[telegram] failed to ingest update", { error });
    return new Response("Temporary failure", { status: 500 });
  }
  return ok();
}
