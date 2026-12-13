import { describe, expect, it } from "vitest";
import { connectCalendarReply, HELP_TEXT, helpText, parseCommand, startText, WELCOME_LINE } from "./router";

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

const QUESTION_HELP = ["When I ask you a question:", "• tap a button, or reply with its number", "• reply skip to ignore it"];

describe("helpText", () => {
  it("Telegram lists the bot commands, then how to answer questions", () => {
    expect(helpText("telegram")).toBe(
      [
        "Commands:",
        "• /connect_calendar — link your Google Calendar",
        "• /calendar_status — show which account is linked",
        "• /disconnect_calendar — unlink it",
        "• /test_reminder — add a test event 3 minutes from now",
        "• /remind — add the last dates I found to your calendar",
        "• /help — this list",
        "",
        ...QUESTION_HELP,
      ].join("\n"),
    );
  });

  it("WhatsApp lists the same commands as plain words", () => {
    expect(helpText("whatsapp")).toBe(HELP_TEXT);
    expect(HELP_TEXT).toBe(
      [
        "Commands:",
        "• connect calendar — link your Google Calendar",
        "• calendar status — show which account is linked",
        "• disconnect calendar — unlink it",
        "• test reminder — add a test event 3 minutes from now",
        "• remind — add the last dates I found to your calendar",
        "• help — this list",
        "",
        ...QUESTION_HELP,
      ].join("\n"),
    );
  });

  it("every listed WhatsApp command parses as a command", () => {
    const listed = HELP_TEXT.split("\n")
      .filter((line) => line.includes(" — "))
      .map((line) => line.slice(2, line.indexOf(" — ")));
    expect(listed).toHaveLength(6);
    for (const words of listed) expect(parseCommand(words)).not.toBeNull();
  });

  it("has no greeting line (that's only for /start)", () => {
    expect(HELP_TEXT).not.toContain(WELCOME_LINE);
    expect(helpText("telegram")).not.toContain(WELCOME_LINE);
  });
});

describe("startText", () => {
  it("puts the greeting on top of the help list", () => {
    expect(WELCOME_LINE).toBe(
      "Hi! Send me notes, links, photos, PDFs or voice notes — I'll save them and remind you of dates.",
    );
    expect(startText("telegram")).toBe(`${WELCOME_LINE}\n\n${helpText("telegram")}`);
    expect(startText("whatsapp")).toBe(`${WELCOME_LINE}\n\n${HELP_TEXT}`);
  });

  it("only the normalized /start is the start command, not the word 'start'", () => {
    expect(parseCommand("/start")).toBe("start");
    expect(parseCommand("start")).toBeNull();
    expect(parseCommand("help")).toBe("help");
  });
});
