import { describe, expect, it, vi } from "vitest";
import { createFakeDb } from "@/test/fake-db";

/** A user who never connected has no google_connections row: that must be "disconnected", not an error. */

const fake = createFakeDb();
vi.mock("@/lib/db/client", () => ({ getDb: () => fake.db }));
vi.mock("./oauth", () => ({ createOAuthClient: vi.fn() }));
vi.mock("./crypto", async (importOriginal) => ({ ...(await importOriginal<typeof import("./crypto")>()) }));

const { CalendarDisconnectedError, getAccessToken } = await import("./client");

describe("getAccessToken without a google_connections row", () => {
  it("throws CalendarDisconnectedError, which create-calendar-event turns into a connect link", async () => {
    fake.queue([]);
    await expect(getAccessToken("user-1")).rejects.toBeInstanceOf(CalendarDisconnectedError);
  });
});
