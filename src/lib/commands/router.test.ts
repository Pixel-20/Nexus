import { describe, expect, it } from "vitest";
import { connectCalendarReply, HELP_TEXT, parseCommand } from "./router";

describe("parseCommand", () => {
  it("matches commands case-insensitively after trimming", () => {
    expect(parseCommand("connect calendar")).toBe("connect_calendar");
    expect(parseCommand("  Connect Calendar \n")).toBe("connect_calendar");
    expect(parseCommand("CALENDAR   STATUS")).toBe("calendar_status");
    expect(parseCommand("disconnect calendar")).toBe("disconnect_calendar");
    expect(parseCommand("Test reminder")).toBe("test_reminder");
    expect(parseCommand("HELP")).toBe("help");
    expect(parseCommand(" Remind ")).toBe("remind");
  });

  it("does not treat answers to questions as commands", () => {
    for (const text of ["1", "yes", "skip", "remind me to call mom"]) expect(parseCommand(text)).toBeNull();
  });

  it("ignores anything that is not exactly a command", () => {
    for (const text of [undefined, null, "", "help me", "please connect calendar", "connect calendar.", "toString"]) {
      expect(parseCommand(text)).toBeNull();
    }
  });
});

describe("connectCalendarReply", () => {
  it("includes the link and the Chrome hint", () => {
    expect(connectCalendarReply("https://nexus.example/connect?t=abc")).toBe(
      "Tap to connect Google Calendar (valid 10 min):\nhttps://nexus.example/connect?t=abc\nIf Google shows 'disallowed_useragent', open the link in Chrome.",
    );
  });
});

describe("HELP_TEXT", () => {
  it("explains how to answer questions", () => {
    expect(HELP_TEXT).toContain(
      "Tap a button or reply with a number to answer my questions · skip — drop my question · remind — add the last date I found",
    );
  });
});
