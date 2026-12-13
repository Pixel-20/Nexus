import { env } from "@/lib/env";
import { telegramChannel } from "./telegram/client";
import type { Channel, ChannelName } from "./types";
import { whatsappChannel } from "./whatsapp/client";

export type { Channel, ChannelName, InboundAnswer, InboundEvent } from "./types";

const CHANNELS: Record<ChannelName, Channel> = { whatsapp: whatsappChannel, telegram: telegramChannel };

/** The adapter for env.CHANNEL (only one channel is active at a time). */
export function getChannel(): Channel {
  return CHANNELS[env.CHANNEL];
}
