import { safeEqual } from "@/lib/security/safe-equal";

export const TELEGRAM_SECRET_HEADER = "x-telegram-bot-api-secret-token";

/**
 * Checks the X-Telegram-Bot-Api-Secret-Token header (set via setWebhook's
 * secret_token) against TELEGRAM_WEBHOOK_SECRET, in constant time.
 * A missing header or an unset secret is a failure. Never throws.
 */
export function verifyTelegramSecret(header: string | null | undefined, secret: string | null | undefined): boolean {
  if (!header || !secret) return false;
  return safeEqual(header, secret);
}
