import { createHmac, timingSafeEqual } from "node:crypto";

export { safeEqual } from "@/lib/security/safe-equal";

const SIGNATURE_HEADER = /^sha256=([0-9a-fA-F]{64})$/;

/**
 * Verifies Meta's `X-Hub-Signature-256` header: "sha256=" + hex(HMAC-SHA256(appSecret, rawBody)).
 * `rawBody` must be the exact request body string, read before any JSON parsing.
 * Returns false (never throws) for a missing or malformed header.
 */
export function verifySignature(rawBody: string, header: string | null, appSecret: string): boolean {
  if (!header || !appSecret) return false;
  const match = SIGNATURE_HEADER.exec(header.trim());
  if (!match) return false;

  // Both buffers are exactly 32 bytes: the regex fixes the provided length, so
  // timingSafeEqual can never throw on a length mismatch.
  const provided = Buffer.from(match[1], "hex");
  const expected = createHmac("sha256", appSecret).update(rawBody, "utf8").digest();
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}
