import { and, eq } from "drizzle-orm";
import type { Metadata } from "next";
import { connection } from "next/server";
import { Suspense } from "react";
import { peekConnectToken } from "@/lib/calendar/connect-tokens";
import { getDb } from "@/lib/db/client";
import { googleConnections, users } from "@/lib/db/schema";
import { maskPhoneForDisplay } from "@/lib/channels/whatsapp/allowlist";
import { CHANNEL_LABELS, commandHint } from "@/lib/channels/wording";
import { env } from "@/lib/env";

export const metadata: Metadata = {
  title: "Connect Google Calendar · Nexus",
  // The page URL carries the connect token: keep it out of Referer headers and indexes.
  referrer: "no-referrer",
  robots: { index: false, follow: false },
};

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

const buttonStyle = {
  display: "inline-block",
  padding: "12px 20px",
  background: "#1a73e8",
  color: "#fff",
  borderRadius: 6,
  textDecoration: "none",
  fontWeight: 600,
} as const;

function Expired() {
  return (
    <p>
      This link expired. Send {commandHint(env.CHANNEL, "connect calendar")} on {CHANNEL_LABELS[env.CHANNEL]} again.
    </p>
  );
}

/** Who the link is for: Telegram shows the display name, WhatsApp the masked number. */
function accountLabel(user: { channel: "whatsapp" | "telegram"; externalId: string; displayName: string | null }): string {
  if (user.channel === "telegram") return user.displayName?.trim() || "your Telegram account";
  return maskPhoneForDisplay(user.externalId);
}

async function ConnectBody({ searchParams }: { searchParams: SearchParams }) {
  // Request-time only (cacheComponents): the token check reads the clock and the DB, so wait for the
  // real request before anything time-dependent runs. Inside the page's <Suspense> boundary.
  await connection();
  const { t } = await searchParams;
  const token = typeof t === "string" ? t : null;
  const userId = token ? await peekConnectToken(token) : null;
  if (!token || !userId) return <Expired />;

  const db = getDb();
  const [[user], [conn]] = await Promise.all([
    db
      .select({ channel: users.channel, externalId: users.externalId, displayName: users.displayName })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1),
    db
      .select({ email: googleConnections.googleEmail })
      .from(googleConnections)
      .where(and(eq(googleConnections.userId, userId), eq(googleConnections.status, "active")))
      .limit(1),
  ]);
  if (!user) return <Expired />;

  return (
    <>
      <p>Connect Google Calendar for {accountLabel(user)}</p>
      {conn && <p>Currently connected: {conn.email ?? "(unknown email)"}</p>}
      <p>
        {/* Plain <a>, not <Link>: this is a full navigation to a route handler that redirects to Google. */}
        <a href={`/api/google/start?t=${encodeURIComponent(token)}`} style={buttonStyle}>
          Connect Google Calendar
        </a>
      </p>
    </>
  );
}

export default function ConnectPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <main style={{ fontFamily: "system-ui, sans-serif", maxWidth: 480, margin: "48px auto", padding: "0 16px" }}>
      <h1 style={{ fontSize: 22 }}>Nexus</h1>
      <Suspense fallback={<p>Loading…</p>}>
        <ConnectBody searchParams={searchParams} />
      </Suspense>
    </main>
  );
}
