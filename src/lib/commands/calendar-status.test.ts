import { beforeEach, describe, expect, it, vi } from "vitest";
import { googleConnections, users } from "@/lib/db/schema";

/**
 * "calendar status" runs the real getAccessToken with forceRefresh; only the
 * Google refresh call, the DB, token crypto and the connect link are mocked.
 */

const mocks = vi.hoisted(() => ({
  refreshAccessToken: vi.fn(),
  setCredentials: vi.fn(),
  createConnectToken: vi.fn(async () => "fresh-token"),
  updates: [] as Array<{ table: unknown; values: Record<string, unknown> }>,
  connection: null as Record<string, unknown> | null,
}));

vi.mock("@/lib/calendar/oauth", () => ({
  createOAuthClient: () => ({
    setCredentials: mocks.setCredentials,
    refreshAccessToken: mocks.refreshAccessToken,
  }),
  connectUrl: (t: string) => `https://nexus.example/connect?t=${t}`,
}));

vi.mock("@/lib/calendar/crypto", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/calendar/crypto")>()),
  encrypt: (s: string) => `enc:${s}`,
  decrypt: (s: string) => s.replace(/^enc:/, ""),
}));

vi.mock("@/lib/calendar/connect-tokens", () => ({ createConnectToken: mocks.createConnectToken }));
vi.mock("@/lib/env", () => ({ env: { CHANNEL: "whatsapp", DEFAULT_TIMEZONE: "Asia/Kolkata" } }));

vi.mock("@/lib/db/client", () => ({
  getDb: () => ({
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          limit: async () => {
            if (table === googleConnections) return mocks.connection ? [mocks.connection] : [];
            if (table === users) return [{ timezone: "Asia/Kolkata" }];
            return [];
          },
        }),
      }),
    }),
    update: (table: unknown) => ({
      set: (values: Record<string, unknown>) => ({
        where: async () => {
          mocks.updates.push({ table, values });
        },
      }),
    }),
  }),
}));

const { runCommand } = await import("./router");

const USER_ID = "00000000-0000-0000-0000-000000000001";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.updates.length = 0;
  // A cached access token that is still valid for an hour: status must ignore it.
  mocks.connection = {
    userId: USER_ID,
    status: "active",
    email: "me@example.com",
    googleEmail: "me@example.com",
    connectedAt: new Date("2026-12-01T06:00:00Z"),
    accessTokenEnc: "enc:cached-access",
    accessTokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
    refreshTokenEnc: "enc:refresh-1",
  };
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("calendar status", () => {
  it("forces a refresh even with a valid cached token, then reports the connection", async () => {
    mocks.refreshAccessToken.mockResolvedValue({
      credentials: { access_token: "new-access", expiry_date: Date.now() + 3_600_000 },
    });

    const { reply } = await runCommand("calendar_status", { userId: USER_ID });

    expect(mocks.setCredentials).toHaveBeenCalledWith({ refresh_token: "refresh-1" });
    expect(mocks.refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(reply).toMatch(/^Connected as me@example\.com since /);
    expect(mocks.updates).toHaveLength(1);
    expect(mocks.updates[0].values).toMatchObject({ accessTokenEnc: "enc:new-access" });
    expect(mocks.createConnectToken).not.toHaveBeenCalled();
  });

  it("on invalid_grant marks the connection revoked and replies with a fresh connect link", async () => {
    mocks.refreshAccessToken.mockRejectedValue(
      Object.assign(new Error("invalid_grant"), {
        config: { data: "refresh_token=refresh-1&client_secret=SHHH" },
        response: { status: 400, data: { error: "invalid_grant", error_description: "Token has been expired or revoked." } },
      }),
    );

    const { reply } = await runCommand("calendar_status", { userId: USER_ID });

    expect(mocks.refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(mocks.updates).toHaveLength(1);
    expect(mocks.updates[0].table).toBe(googleConnections);
    expect(mocks.updates[0].values.status).toBe("revoked");
    expect(String(mocks.updates[0].values.revokedReason)).not.toMatch(/SHHH|refresh-1/);
    expect(mocks.createConnectToken).toHaveBeenCalledWith(USER_ID);
    expect(reply).toContain("Your Google Calendar got disconnected.");
    expect(reply).toContain("https://nexus.example/connect?t=fresh-token");
    expect(reply).not.toContain("Connected as");
  });

  it("does not revoke on a transient refresh failure", async () => {
    mocks.refreshAccessToken.mockRejectedValue(
      Object.assign(new Error("Internal error"), { response: { status: 500, data: { error: "internal_failure" } } }),
    );

    const { reply } = await runCommand("calendar_status", { userId: USER_ID });

    expect(mocks.updates).toHaveLength(0);
    expect(mocks.createConnectToken).not.toHaveBeenCalled();
    expect(reply).toMatch(/^Connected as me@example\.com since .*couldn't reach Google/);
  });

  it("does not call Google when not connected", async () => {
    mocks.connection = null;
    const { reply } = await runCommand("calendar_status", { userId: USER_ID });
    expect(reply).toBe("Not connected. Send 'connect calendar'.");
    expect(mocks.refreshAccessToken).not.toHaveBeenCalled();
  });
});
