/** Exact match against the parsed ALLOWED_WA_IDS list (digits only, no "+"). */
export function isAllowedWaId(waId: string, allowed: readonly string[]): boolean {
  return allowed.includes(waId);
}

/**
 * For pages: "+•••••3210". Shows only the last 4 digits; the bullet count is
 * fixed so the number's length is not revealed either.
 */
export function maskPhoneForDisplay(waId: string): string {
  return `+•••••${waId.slice(-4)}`;
}

/** For logs: keeps only the last 4 digits, e.g. "919876543210" -> "********3210". */
export function maskWaId(waId: string): string {
  if (waId.length <= 4) return "*".repeat(waId.length);
  return "*".repeat(waId.length - 4) + waId.slice(-4);
}
