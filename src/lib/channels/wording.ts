import type { ChannelName } from "./types";

/** Pure, channel-aware bits of user-facing text. */

export const CHANNEL_LABELS: Record<ChannelName, string> = { whatsapp: "WhatsApp", telegram: "Telegram" };

/**
 * How to tell the user to send a command: Telegram shows the bot command
 * ("/connect_calendar"), WhatsApp the words in quotes ("'connect calendar'").
 * The typed words work on both.
 */
export function commandHint(channel: ChannelName, words: string): string {
  return channel === "telegram" ? `/${words.trim().replace(/\s+/g, "_")}` : `'${words}'`;
}
