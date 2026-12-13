import type { NextRequest } from "next/server";
import { env } from "@/lib/env";
import { extractMessages, toInboundEvent, webhookPayloadSchema } from "@/lib/channels/whatsapp/types";
import { verifySignature } from "@/lib/channels/whatsapp/verify";
import { ingestEvent } from "@/lib/messaging/ingest";
import { safeEqual } from "@/lib/security/safe-equal";

// No `export const runtime`: next.config has cacheComponents enabled, which
// rejects that segment config (even "nodejs"). Node.js is already the only runtime.

const ok = () => new Response(null, { status: 200 });
/** Only the active channel's webhook exists (CHANNEL in env). */
const notFound = () => new Response("Not found", { status: 404 });

/** Picks code, title, message and error_data.details from a status's `errors` array (loosely typed). */
function statusErrors(errors: unknown) {
  if (!Array.isArray(errors)) return undefined;
  return errors.map((e: unknown) => {
    const err = (e ?? {}) as Record<string, unknown>;
    const data = (err.error_data ?? {}) as Record<string, unknown>;
    return { code: err.code, title: err.title, message: err.message, details: data.details };
  });
}

/** Meta's one-time subscription handshake. */
export async function GET(req: NextRequest) {
  if (env.CHANNEL !== "whatsapp") return notFound();
  const params = req.nextUrl.searchParams;
  const mode = params.get("hub.mode");
  const token = params.get("hub.verify_token");
  const challenge = params.get("hub.challenge");

  if (mode === "subscribe" && token !== null && challenge !== null && env.WHATSAPP_VERIFY_TOKEN !== undefined && safeEqual(token, env.WHATSAPP_VERIFY_TOKEN)) {
    return new Response(challenge, { status: 200, headers: { "Content-Type": "text/plain" } });
  }
  return new Response("Forbidden", { status: 403 });
}

export async function POST(req: NextRequest) {
  if (env.CHANNEL !== "whatsapp") return notFound();
  const rawBody = await req.text(); // raw bytes are what Meta signed; read before parsing
  if (!verifySignature(rawBody, req.headers.get("x-hub-signature-256"), env.WHATSAPP_APP_SECRET ?? "")) {
    console.warn("[whatsapp] webhook signature check failed");
    return new Response("Invalid signature", { status: 401 });
  }

  // From here on the request is authentic: answer 200 for anything we choose to
  // skip, so Meta does not retry it.
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    console.warn("[whatsapp] webhook body is not JSON; ignoring");
    return ok();
  }

  const parsed = webhookPayloadSchema.safeParse(json);
  if (!parsed.success) {
    console.warn("[whatsapp] webhook payload did not match schema; ignoring", {
      issues: parsed.error.issues.slice(0, 5).map((i) => ({ path: i.path.join("."), code: i.code })),
    });
    return ok();
  }
  if (parsed.data.object !== "whatsapp_business_account") return ok();

  // Delivery receipts: log only, never sent to Inngest.
  for (const entry of parsed.data.entry) {
    for (const change of entry.changes) {
      for (const status of change.value.statuses ?? []) {
        console.log("[whatsapp] status", {
          id: status.id,
          status: status.status,
          recipient_id: status.recipient_id,
          errors: statusErrors(status.errors),
        });
      }
    }
  }

  try {
    for (const { message, displayName } of extractMessages(parsed.data)) {
      await ingestEvent(toInboundEvent(message, displayName), message);
    }
  } catch (err) {
    // DB or Inngest unavailable: a 500 makes Meta retry later. Safe, because
    // ingestion is idempotent per external_message_id.
    const error = err instanceof Error ? `${err.name}: ${err.message.slice(0, 300)}` : "unknown error";
    console.error("[whatsapp] failed to ingest webhook", { error });
    return new Response("Temporary failure", { status: 500 });
  }

  return ok();
}
