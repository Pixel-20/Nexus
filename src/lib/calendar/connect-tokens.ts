import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { connectTokens } from "@/lib/db/schema";

/**
 * One-time links that bind a browser OAuth flow to a WhatsApp user.
 * Only the sha256 of the token is stored; the raw token lives in the link.
 */

export const CONNECT_TOKEN_TTL_MS = 10 * 60 * 1000;
const TOKEN_BYTES = 32;
/** 32 random bytes as base64url, no padding = 43 chars. */
const TOKEN_FORMAT = /^[A-Za-z0-9_-]{43}$/;

export function generateRawConnectToken(): string {
  return randomBytes(TOKEN_BYTES).toString("base64url");
}

export function isWellFormedConnectToken(raw: unknown): raw is string {
  return typeof raw === "string" && TOKEN_FORMAT.test(raw);
}

export function hashConnectToken(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

export function connectTokenExpiresAt(now: Date): Date {
  return new Date(now.getTime() + CONNECT_TOKEN_TTL_MS);
}

export function isConnectTokenUsable(row: { usedAt: Date | null; expiresAt: Date }, now: Date): boolean {
  return row.usedAt === null && row.expiresAt.getTime() > now.getTime();
}

export async function createConnectToken(userId: string, now: Date = new Date()): Promise<string> {
  const raw = generateRawConnectToken();
  await getDb()
    .insert(connectTokens)
    .values({ userId, tokenHash: hashConnectToken(raw), expiresAt: connectTokenExpiresAt(now) });
  return raw;
}

/**
 * Returns the userId if the token is valid, without consuming it. The clock is
 * read after the query (not as a default parameter), so a Server Component
 * never reads the time before its uncached data.
 */
export async function peekConnectToken(raw: unknown, now?: Date): Promise<string | null> {
  if (!isWellFormedConnectToken(raw)) return null;
  const [row] = await getDb()
    .select({ userId: connectTokens.userId, usedAt: connectTokens.usedAt, expiresAt: connectTokens.expiresAt })
    .from(connectTokens)
    .where(eq(connectTokens.tokenHash, hashConnectToken(raw)))
    .limit(1);
  return row && isConnectTokenUsable(row, now ?? new Date()) ? row.userId : null;
}

/** Atomically marks the token used. Returns the userId, or null if invalid, used or expired. */
export async function consumeConnectToken(raw: unknown): Promise<string | null> {
  if (!isWellFormedConnectToken(raw)) return null;
  const [row] = await getDb()
    .update(connectTokens)
    .set({ usedAt: sql`now()` })
    .where(
      and(
        eq(connectTokens.tokenHash, hashConnectToken(raw)),
        isNull(connectTokens.usedAt),
        gt(connectTokens.expiresAt, sql`now()`),
      ),
    )
    .returning({ userId: connectTokens.userId });
  return row?.userId ?? null;
}
