import { OAuth2Client } from "google-auth-library";
import { env } from "@/lib/env";
import { safeEqual } from "@/lib/security/safe-equal";

export const CALENDAR_EVENTS_SCOPE = "https://www.googleapis.com/auth/calendar.events";
export const OAUTH_SCOPES = ["openid", "email", CALENDAR_EVENTS_SCOPE];

/** Cookies set by /api/google/start and read by /api/google/callback. */
export const OAUTH_COOKIES = { state: "g_state", verifier: "g_verifier", connectToken: "g_ct" } as const;
export const OAUTH_COOKIE_PATH = "/api/google";
export const OAUTH_COOKIE_MAX_AGE_S = 600;

export type ConnectStatus = "connected" | "cancelled" | "missing_scope" | "expired" | "error";

/** Absolute URL on this app, tolerant of a trailing slash in APP_URL. */
export function appUrl(path: string): string {
  return `${env.APP_URL.replace(/\/+$/, "")}${path}`;
}

export function googleRedirectUri(): string {
  return appUrl("/api/google/callback");
}

export function doneUrl(status: ConnectStatus): string {
  return appUrl(`/connect/done?status=${status}`);
}

/** The link sent on WhatsApp. */
export function connectUrl(rawConnectToken: string): string {
  return appUrl(`/connect?t=${encodeURIComponent(rawConnectToken)}`);
}

export function createOAuthClient(): OAuth2Client {
  return new OAuth2Client({
    clientId: env.GOOGLE_CLIENT_ID,
    clientSecret: env.GOOGLE_CLIENT_SECRET,
    redirectUri: googleRedirectUri(),
  });
}

/** Timing-safe; false if either side is missing or empty. */
export function statesMatch(fromQuery: string | null | undefined, fromCookie: string | null | undefined): boolean {
  if (!fromQuery || !fromCookie) return false;
  return safeEqual(fromQuery, fromCookie);
}

/** `scope` is Google's space-delimited list of granted scopes. */
export function hasCalendarScope(scope: string | null | undefined): boolean {
  return (scope ?? "").split(/\s+/).includes(CALENDAR_EVENTS_SCOPE);
}
