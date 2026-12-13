import { describe, expect, it } from "vitest";
import { calendarNotConnectedReply } from "./calendar-shared";

describe("calendarNotConnectedReply", () => {
  const url = "https://nexus.example/connect?t=abc";

  it("gives a user who never connected a first-time connect link, not a 'disconnected' warning", () => {
    const text = calendarNotConnectedReply("Dentist", url, false);
    expect(text).toContain(url);
    expect(text).toContain("connect Google Calendar first");
    expect(text).not.toMatch(/disconnected/i);
  });

  it("tells a previously connected user to reconnect", () => {
    expect(calendarNotConnectedReply("Dentist", url, true)).toBe(
      `⚠️ Google Calendar is disconnected. I saved 'Dentist' and will add it once you reconnect (10 min link): ${url}`,
    );
  });
});
