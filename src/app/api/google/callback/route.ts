import { type NextRequest, NextResponse } from "next/server";
import { calendarConnected, inngest } from "@/inngest/client";
import { describeGoogleError } from "@/lib/calendar/client";
import { consumeConnectToken } from "@/lib/calendar/connect-tokens";
import { encrypt } from "@/lib/calendar/crypto";
import { CHANNEL_LABELS } from "@/lib/channels/wording";
import {
  type ConnectStatus,
  createOAuthClient,
  doneUrl,
  hasCalendarScope,
  OAUTH_COOKIE_PATH,
  OAUTH_COOKIES,
  statesMatch,
} from "@/lib/calendar/oauth";
import { getDb } from "@/lib/db/client";
import { googleConnections } from "@/lib/db/schema";
import { env } from "@/lib/env";

// No `export const runtime`: cacheComponents rejects it (see CLAUDE.md).
// Never log the code, tokens, verifier or client secret. Errors from
// google-auth-library carry the request body, so only describeGoogleError() is logged.

function clearCookies(res: NextResponse): NextResponse {
  for (const name of Object.values(OAUTH_COOKIES)) {
    res.cookies.set(name, "", { httpOnly: true, secure: true, sameSite: "lax", path: OAUTH_COOKIE_PATH, maxAge: 0 });
  }
  return res;
}

const finish = (status: ConnectStatus) => clearCookies(NextResponse.redirect(doneUrl(status)));

export async function GET(req: NextRequest) {
  const params = req.nextUrl.searchParams;

  const oauthError = params.get("error");
  if (oauthError) {
    if (oauthError === "access_denied") return finish("cancelled");
    console.warn("[google] authorization error", { error: oauthError.slice(0, 100) });
    return finish("error");
  }

  // State first, so a forged callback cannot burn the user's connect token.
  if (!statesMatch(params.get("state"), req.cookies.get(OAUTH_COOKIES.state)?.value)) {
    console.warn("[google] OAuth state mismatch");
    return clearCookies(new NextResponse(`Invalid OAuth state. Start again from ${CHANNEL_LABELS[env.CHANNEL]}.`, { status: 400 }));
  }

  const userId = await consumeConnectToken(req.cookies.get(OAUTH_COOKIES.connectToken)?.value);
  if (!userId) return finish("expired");

  const code = params.get("code");
  const codeVerifier = req.cookies.get(OAUTH_COOKIES.verifier)?.value;
  if (!code || !codeVerifier) {
    console.warn("[google] callback missing code or verifier");
    return finish("error");
  }

  const client = createOAuthClient();
  let tokens;
  try {
    ({ tokens } = await client.getToken({ code, codeVerifier }));
  } catch (err) {
    console.error("[google] code exchange failed", { error: describeGoogleError(err) });
    return finish("error");
  }

  if (!tokens.id_token) {
    console.error("[google] token response had no id_token");
    return finish("error");
  }
  let email: string | null;
  try {
    const ticket = await client.verifyIdToken({ idToken: tokens.id_token, audience: env.GOOGLE_CLIENT_ID });
    email = ticket.getPayload()?.email ?? null;
  } catch (err) {
    console.error("[google] id_token verification failed", { error: describeGoogleError(err) });
    return finish("error");
  }

  if (!hasCalendarScope(tokens.scope)) return finish("missing_scope");

  if (!tokens.refresh_token) {
    console.error("[google] no refresh token; user should remove Nexus at myaccount.google.com/permissions and retry");
    return finish("error");
  }

  const now = new Date();
  const values = {
    googleEmail: email,
    refreshTokenEnc: encrypt(tokens.refresh_token),
    accessTokenEnc: tokens.access_token ? encrypt(tokens.access_token) : null,
    accessTokenExpiresAt: tokens.expiry_date ? new Date(tokens.expiry_date) : null,
    scopes: tokens.scope ?? null,
    status: "active" as const,
    connectedAt: now,
    lastRefreshedAt: now,
    revokedReason: null,
  };
  await getDb()
    .insert(googleConnections)
    .values({ userId, ...values })
    .onConflictDoUpdate({ target: googleConnections.userId, set: values });

  try {
    await inngest.send(calendarConnected.create({ userId }));
  } catch (err) {
    // The connection is saved; only the WhatsApp confirmation / pending flush is lost.
    console.error("[google] failed to send calendar/connected event", {
      error: err instanceof Error ? `${err.name}: ${err.message.slice(0, 200)}` : "unknown error",
    });
  }

  return finish("connected");
}
