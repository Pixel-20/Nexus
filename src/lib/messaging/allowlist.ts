import type { ChannelName } from "@/lib/channels/types";
import { env } from "@/lib/env";

/**
 * Per-channel allowlist: ALLOWED_WA_IDS for WhatsApp, ALLOWED_TELEGRAM_IDS
 * for Telegram. An id allowed on one channel is never allowed on the other.
 */
export type AllowLists = Partial<Record<ChannelName, readonly string[] | undefined>>;

/** Pure: exact match against the channel's own list. */
export function isAllowedSender(channel: ChannelName, externalId: string, lists: AllowLists): boolean {
  return Boolean(externalId) && (lists[channel] ?? []).includes(externalId);
}

export function envAllowLists(): AllowLists {
  return { whatsapp: env.ALLOWED_WA_IDS, telegram: env.ALLOWED_TELEGRAM_IDS };
}

/** For logs: keeps only the last 4 characters, e.g. "919876543210" -> "********3210". */
export function maskId(id: string): string {
  if (id.length <= 4) return "*".repeat(id.length);
  return "*".repeat(id.length - 4) + id.slice(-4);
}
