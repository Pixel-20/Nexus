import { describe, expect, it } from "vitest";
import type { InboundAnswer } from "@/lib/channels/types";
import { routeInbound } from "./route";

const none: InboundAnswer = {};
const text = (t: string, replyToMessageId?: string): InboundAnswer => ({ text: t, ...(replyToMessageId ? { replyToMessageId } : {}) });

describe("routeInbound", () => {
  it("sends commands to the command router, even with a question open", () => {
    expect(routeInbound({ messageType: "text", inbound: text("help"), isCommand: true, via: "open" })).toEqual({
      type: "command",
    });
    expect(routeInbound({ messageType: "text", inbound: text("remind"), isCommand: true, via: null })).toEqual({
      type: "command",
    });
  });

  it("sends a message that is only a number, yes/no or skip to the open question, before commands", () => {
    for (const t of ["1", "yes", "nahi", "skip"]) {
      expect(routeInbound({ messageType: "text", inbound: text(t), isCommand: true, via: "open" })).toEqual({
        type: "answer",
      });
      expect(routeInbound({ messageType: "text", inbound: text(t), isCommand: false, via: "open" })).toEqual({
        type: "answer",
      });
    }
  });

  it("treats a bare number as a normal message when no question is open", () => {
    expect(routeInbound({ messageType: "text", inbound: text("2"), isCommand: false, via: null })).toEqual({
      type: "new_message",
    });
  });

  it("sends other text to the question when one is open (AI decides answer vs new message)", () => {
    expect(
      routeInbound({ messageType: "text", inbound: text("buy milk"), isCommand: false, via: "open" }),
    ).toEqual({ type: "answer" });
  });

  it("treats a swipe-reply to a question as an answer to it", () => {
    expect(
      routeInbound({ messageType: "text", inbound: text("the 6th", "wamid.Q"), isCommand: false, via: "context" }),
    ).toEqual({ type: "answer" });
  });

  it("routes button taps to their question, or reports a stale tap", () => {
    const tap: InboundAnswer = { tap: { data: "q:yes", unreadable: false }, replyToMessageId: "wamid.Q" };
    expect(routeInbound({ messageType: "interactive", inbound: tap, isCommand: false, via: "context" })).toEqual({
      type: "answer",
    });
    expect(routeInbound({ messageType: "button", inbound: tap, isCommand: false, via: "button" })).toEqual({
      type: "answer",
    });
    expect(routeInbound({ messageType: "interactive", inbound: tap, isCommand: false, via: null })).toEqual({
      type: "stale_tap",
    });
  });

  it("handles a 131000 tap: ask for the number if context.id is our question", () => {
    const broken: InboundAnswer = { tap: { data: null, unreadable: true }, replyToMessageId: "wamid.Q" };
    expect(routeInbound({ messageType: "unsupported", inbound: broken, isCommand: false, via: "context" })).toEqual({
      type: "unreadable_tap",
    });
    expect(routeInbound({ messageType: "unsupported", inbound: broken, isCommand: false, via: null })).toEqual({
      type: "stale_tap",
    });
  });

  it("treats non-text messages as new messages", () => {
    expect(routeInbound({ messageType: "image", inbound: none, isCommand: false, via: "open" })).toEqual({
      type: "new_message",
    });
  });
});

describe("routeInbound: Telegram", () => {
  it("routes a callback_query tap to its question via the tapped message, or reports it stale", () => {
    const tap: InboundAnswer = { tap: { data: "0123:yes", unreadable: false }, replyToMessageId: "42:7" };
    expect(routeInbound({ messageType: "interactive", inbound: tap, isCommand: false, via: "context" })).toEqual({ type: "answer" });
    expect(routeInbound({ messageType: "interactive", inbound: tap, isCommand: false, via: null })).toEqual({ type: "stale_tap" });
  });
});

describe("routeInbound: voice notes", () => {
  it("routes a transcribed voice note exactly like text", () => {
    expect(routeInbound({ messageType: "voice", inbound: text("yes"), isCommand: false, via: "open" })).toEqual({ type: "answer" });
    expect(routeInbound({ messageType: "voice", inbound: text("help"), isCommand: true, via: null })).toEqual({ type: "command" });
    expect(routeInbound({ messageType: "voice", inbound: text("the 6th", "wamid.Q"), isCommand: false, via: "context" })).toEqual({
      type: "answer",
    });
    expect(routeInbound({ messageType: "voice", inbound: text("buy milk"), isCommand: false, via: null })).toEqual({
      type: "new_message",
    });
  });

  it("an image or untranscribed audio never answers a question", () => {
    expect(routeInbound({ messageType: "image", inbound: none, isCommand: false, via: "open" })).toEqual({ type: "new_message" });
    expect(routeInbound({ messageType: "audio", inbound: none, isCommand: false, via: "open" })).toEqual({ type: "new_message" });
  });
});
