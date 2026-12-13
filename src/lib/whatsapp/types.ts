import { z } from "zod";

/**
 * Zod schemas for the WhatsApp Cloud API webhook payload. Only the fields we
 * use are declared; every object is loose (unknown fields pass through) so
 * new fields from Meta never break parsing.
 */

const mediaFields = {
  id: z.string(),
  mime_type: z.string().optional(),
  sha256: z.string().optional(),
  caption: z.string().optional(),
};

const replySchema = z.looseObject({ id: z.string(), title: z.string().optional() });

/** Errors Meta attaches to an inbound message it could not deliver normally (e.g. type "unsupported"). */
const messageErrorSchema = z.looseObject({
  code: z.number().optional(),
  title: z.string().optional(),
  message: z.string().optional(),
  error_data: z.looseObject({ details: z.string().optional() }).optional(),
});

export const inboundMessageSchema = z.looseObject({
  id: z.string().min(1),
  from: z.string().min(1),
  timestamp: z.string(), // unix seconds, as a string
  type: z.string(),
  /** Present when the user replied to (swiped) or tapped a button on one of our messages. */
  context: z.looseObject({ from: z.string().optional(), id: z.string().optional() }).optional(),
  text: z.looseObject({ body: z.string() }).optional(),
  image: z.looseObject(mediaFields).optional(),
  document: z.looseObject({ ...mediaFields, filename: z.string().optional() }).optional(),
  audio: z.looseObject({ ...mediaFields, voice: z.boolean().optional() }).optional(),
  /** Reply-button tap (button_reply) or list pick (list_reply). */
  interactive: z
    .looseObject({
      type: z.string().optional(),
      button_reply: replySchema.optional(),
      list_reply: replySchema.optional(),
    })
    .optional(),
  /** Quick-reply button on some flows: payload is our id, text the label. */
  button: z.looseObject({ payload: z.string().optional(), text: z.string().optional() }).optional(),
  errors: z.array(messageErrorSchema).optional(),
});
export type InboundMessage = z.infer<typeof inboundMessageSchema>;

/** Meta's error code on button taps from WhatsApp Web/Desktop that arrive without the button_reply. */
export const TAP_UNREADABLE_ERROR_CODE = 131000;

/** The parts of an inbound message that the question/answer flow needs. Plain JSON. */
export type InboundReply = {
  text: string | null;
  /** Our button id ("<questionId>:<optionId>") from a tap or list pick. */
  buttonId: string | null;
  buttonTitle: string | null;
  /** wamid of the message being replied to / whose button was tapped. */
  contextId: string | null;
  errorCodes: number[];
};

export function toInboundReply(message: InboundMessage): InboundReply {
  const reply = message.interactive?.button_reply ?? message.interactive?.list_reply;
  const buttonId = reply?.id ?? message.button?.payload ?? null;
  const buttonTitle = reply?.title ?? message.button?.text ?? null;
  return {
    text: message.type === "text" ? (message.text?.body ?? null) : null,
    buttonId: buttonId || null,
    buttonTitle: buttonTitle || null,
    contextId: message.context?.id || null,
    errorCodes: (message.errors ?? []).map((e) => e.code).filter((c): c is number => typeof c === "number"),
  };
}

/** A tap Meta could not deliver (131000), still pointing at our message via context.id. */
export function isUnreadableTap(reply: InboundReply): boolean {
  return reply.buttonId === null && reply.contextId !== null && reply.errorCodes.includes(TAP_UNREADABLE_ERROR_CODE);
}

export const contactSchema = z.looseObject({
  wa_id: z.string(),
  profile: z.looseObject({ name: z.string().optional() }).optional(),
});

export const statusSchema = z.looseObject({
  id: z.string(),
  status: z.string(),
  timestamp: z.string().optional(),
  recipient_id: z.string().optional(),
});

export const changeValueSchema = z.looseObject({
  messaging_product: z.string().optional(),
  metadata: z
    .looseObject({
      display_phone_number: z.string().optional(),
      phone_number_id: z.string().optional(),
    })
    .optional(),
  contacts: z.array(contactSchema).optional(),
  messages: z.array(inboundMessageSchema).optional(),
  statuses: z.array(statusSchema).optional(),
});
export type ChangeValue = z.infer<typeof changeValueSchema>;

export const webhookPayloadSchema = z.looseObject({
  object: z.string(),
  entry: z.array(
    z.looseObject({
      id: z.string().optional(),
      changes: z.array(
        z.looseObject({
          field: z.string(),
          value: changeValueSchema,
        }),
      ),
    }),
  ),
});
export type WebhookPayload = z.infer<typeof webhookPayloadSchema>;

/** Maps Meta's message type to our `inbound_type` enum. */
export function toInboundType(type: string): "text" | "image" | "document" | "audio" | "interactive" | "other" {
  if (type === "interactive" || type === "button") return "interactive";
  return type === "text" || type === "image" || type === "document" || type === "audio" ? type : "other";
}

/** Meta's unix-seconds timestamp as a Date, clamped to `now` (never in the future). Falls back to `now`. */
export function messageTime(timestamp: string, now: Date): Date {
  const seconds = Number(timestamp);
  if (!Number.isFinite(seconds) || seconds <= 0) return now;
  return new Date(Math.min(seconds * 1000, now.getTime()));
}

/** Every inbound message in the payload, paired with the sender's profile name if present. */
export function extractMessages(payload: WebhookPayload): { message: InboundMessage; displayName: string | null }[] {
  const out: { message: InboundMessage; displayName: string | null }[] = [];
  for (const entry of payload.entry) {
    for (const change of entry.changes) {
      if (change.field !== "messages") continue;
      const { messages = [], contacts = [] } = change.value; // `statuses` (receipts) are ignored
      for (const message of messages) {
        const name = contacts.find((c) => c.wa_id === message.from)?.profile?.name?.trim();
        out.push({ message, displayName: name || null });
      }
    }
  }
  return out;
}
