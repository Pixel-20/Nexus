import type { Metadata } from "next";
import { Suspense } from "react";
import type { ConnectStatus } from "@/lib/calendar/oauth";
import { CHANNEL_LABELS, commandHint } from "@/lib/channels/wording";
import { env } from "@/lib/env";

export const metadata: Metadata = {
  title: "Google Calendar · Nexus",
  robots: { index: false, follow: false },
};

function messages(): Record<ConnectStatus, string> {
  const on = CHANNEL_LABELS[env.CHANNEL];
  const send = `Send ${commandHint(env.CHANNEL, "connect calendar")} on ${on}`;
  return {
    connected: `Google Calendar is connected. Nexus will confirm on ${on}.`,
    cancelled: `You cancelled, so nothing was connected. ${send} to try again.`,
    missing_scope: `Calendar access wasn't granted. ${send} again and leave the calendar checkbox ticked.`,
    expired: `This link expired or was already used. ${send} for a new one.`,
    error: `Something went wrong connecting Google Calendar. ${send} to try again.`,
  };
}

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

async function StatusMessage({ searchParams }: { searchParams: SearchParams }) {
  const { status } = await searchParams;
  const all = messages();
  const key = typeof status === "string" && Object.hasOwn(all, status) ? (status as ConnectStatus) : "error";
  return <p>{all[key]}</p>;
}

export default function DonePage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <main style={{ fontFamily: "system-ui, sans-serif", maxWidth: 480, margin: "48px auto", padding: "0 16px" }}>
      <h1 style={{ fontSize: 22 }}>Nexus</h1>
      <Suspense fallback={null}>
        <StatusMessage searchParams={searchParams} />
      </Suspense>
      <p>You can close this tab.</p>
    </main>
  );
}
