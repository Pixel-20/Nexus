import { createHash, timingSafeEqual } from "node:crypto";

/** Constant-time string comparison that does not leak length (hashes both sides first). */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a, "utf8").digest();
  const hb = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(ha, hb);
}
