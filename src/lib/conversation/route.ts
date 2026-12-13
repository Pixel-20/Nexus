import { type InboundReply, isUnreadableTap } from "@/lib/whatsapp/types";
import { isShortAnswerText } from "./match";

/** How the question an inbound message might answer was found. */
export type TargetVia = "context" | "button" | "open";

export type Route =
  /** A 131000 tap on one of our questions: ask for the number, keep the question open. */
  | { type: "unreadable_tap" }
  /** A tap (or unreadable tap) for a question that is no longer answerable. */
  | { type: "stale_tap" }
  | { type: "command" }
  /** Goes to the question: matchAnswer, then interpretAnswer if needed. */
  | { type: "answer" }
  /** Normal routing. If a question is open, it is superseded first (safe default). */
  | { type: "new_message" };

/**
 * Pure routing for one inbound message, given whether it is a command and
 * which question (if any) it could answer. Order: taps → commands → question
 * → normal routing; except that a bare number, yes/no or skip goes to the
 * question even before commands. Pass messageType "voice" for a voice note
 * with its transcript as inbound.text: it is routed exactly like text.
 */
export function routeInbound(args: {
  messageType: string;
  inbound: InboundReply;
  isCommand: boolean;
  via: TargetVia | null;
}): Route {
  const { messageType, inbound, isCommand, via } = args;

  if (isUnreadableTap(inbound)) return via === "context" ? { type: "unreadable_tap" } : { type: "stale_tap" };
  if (inbound.buttonId) return via ? { type: "answer" } : { type: "stale_tap" };

  // A transcribed voice note is routed like the text it contains.
  if (messageType !== "text" && messageType !== "voice") return { type: "new_message" };

  const shortAnswer = isShortAnswerText(inbound.text);
  if (isCommand && !(via && shortAnswer)) return { type: "command" };
  if (via) return { type: "answer" };
  return { type: "new_message" };
}
