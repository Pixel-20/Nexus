/**
 * Meta only allows free-form replies within 24h of the user's last inbound message.
 * We stop 10 minutes early to leave margin for clock skew and slow sends.
 */
export const REPLY_WINDOW_MS = (23 * 60 + 50) * 60 * 1000;

/** True only if `lastInboundAt` is known and less than 23h50m before `now`. */
export function isWithinReplyWindow(lastInboundAt: Date | null | undefined, now: Date): boolean {
  if (!lastInboundAt) return false;
  const last = lastInboundAt.getTime();
  if (Number.isNaN(last) || Number.isNaN(now.getTime())) return false;
  return now.getTime() - last < REPLY_WINDOW_MS;
}
