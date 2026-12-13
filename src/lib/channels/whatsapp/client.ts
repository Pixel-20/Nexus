import { MAX_BUTTONS } from "@/lib/conversation/match";
import { env } from "@/lib/env";
import { splitMessage } from "@/lib/messaging/text";
import { requireVar } from "../require-var";
import type { Channel, OutboundButton } from "../types";
import { downloadMedia } from "./media";

/**
 * The WhatsApp Cloud API adapter (Graph API). Allowlist, user lookup and the
 * 24h window are checked by src/lib/messaging before any of this is called.
 */

const GRAPH_BASE_URL = "https://graph.facebook.com";
const REQUEST_TIMEOUT_MS = 15_000;

/** Interactive message limits (Meta "Interactive reply buttons messages"). */
export const MAX_BUTTON_BODY_LENGTH = 1024;

/** Non-2xx from the Graph API. Carries Meta's error code/message only — never request headers. */
export class WhatsAppApiError extends Error {
  constructor(
    readonly httpStatus: number,
    readonly code: number | undefined,
    readonly metaMessage: string,
  ) {
    super(`WhatsApp API error (HTTP ${httpStatus}, code ${code ?? "unknown"}): ${metaMessage}`);
    this.name = "WhatsAppApiError";
  }
}

async function postMessages(payload: Record<string, unknown>): Promise<unknown> {
  const phoneNumberId = requireVar(env.WHATSAPP_PHONE_NUMBER_ID, "WHATSAPP_PHONE_NUMBER_ID");
  const url = `${GRAPH_BASE_URL}/${env.GRAPH_API_VERSION}/${phoneNumberId}/messages`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${requireVar(env.WHATSAPP_TOKEN, "WHATSAPP_TOKEN")}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const error = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
    const code = typeof error?.code === "number" ? error.code : undefined;
    const message = typeof error?.message === "string" ? error.message.slice(0, 500) : "no error message";
    throw new WhatsAppApiError(res.status, code, message);
  }
  return body;
}

function messageId(res: unknown): string | null {
  return (res as { messages?: { id?: string }[] } | null)?.messages?.[0]?.id ?? null;
}

async function postText(to: string, chunk: string): Promise<string | null> {
  return messageId(
    await postMessages({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to,
      type: "text",
      text: { body: chunk, preview_url: false },
    }),
  );
}

async function sendText(to: string, text: string): Promise<string[]> {
  const ids: string[] = [];
  for (const chunk of splitMessage(text)) {
    const id = await postText(to, chunk);
    if (id) ids.push(id);
  }
  return ids;
}

/**
 * Reply buttons (type "interactive", interactive.type "button"). A body over
 * 1024 chars is split: the leading parts go as plain text, the last part
 * carries the buttons. Returns all message ids.
 */
async function sendButtons(to: string, text: string, buttons: OutboundButton[]): Promise<string[]> {
  const chunks = splitMessage(text, MAX_BUTTON_BODY_LENGTH);
  if (chunks.length === 0) throw new Error("Refusing to send an empty message");
  const ids: string[] = [];
  for (const chunk of chunks.slice(0, -1)) {
    const id = await postText(to, chunk);
    if (id) ids.push(id);
  }
  const id = messageId(
    await postMessages({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to,
      type: "interactive",
      interactive: {
        type: "button",
        body: { text: chunks[chunks.length - 1] },
        action: { buttons: buttons.map((b) => ({ type: "reply", reply: { id: b.id, title: b.title } })) },
      },
    }),
  );
  if (id) ids.push(id);
  return ids;
}

/** Marks an inbound message as read (blue ticks). */
export async function markAsRead(waMessageId: string): Promise<void> {
  await postMessages({ messaging_product: "whatsapp", status: "read", message_id: waMessageId });
}

export const whatsappChannel: Channel = {
  name: "whatsapp",
  label: "WhatsApp",
  replyWindow: "24h",
  /** Meta allows at most 3 reply buttons. */
  maxButtons: MAX_BUTTONS,
  sendText,
  sendButtons,
  downloadMedia,
};
