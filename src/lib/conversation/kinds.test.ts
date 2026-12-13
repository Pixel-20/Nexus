import { describe, expect, it } from "vitest";
import {
  chosenReminders,
  datePickSpec,
  followUpQuestion,
  INTENT_UNCLEAR_QUESTION,
  intentUnclearOptions,
  LINK_NOTE_QUESTION,
  needsLinkNote,
  nextDateQuestion,
  offerReminderSpec,
  offeredReminders,
  heardLine,
  takesTextVerbatim,
  VOICE_CHECK_OPTIONS,
  type VoiceCheckContext,
  voiceCheckSpec,
  voiceConfirmedFollowUp,
  voiceRetypeSpec,
} from "./kinds";
import { MAX_BUTTONS, renderQuestion } from "./match";

const TZ = "Asia/Kolkata";
const reminder = { title: "Dentist", startAt: "2026-12-19T18:00:00+05:30", allDay: false };
const dateQuestion = {
  title: "Exam",
  question: "Which 5th do you mean?",
  options: [
    { label: "5 Jan", startAt: "2027-01-05T00:00:00+05:30", allDay: true },
    { label: "5 Feb 8pm", startAt: "2027-02-05T20:00:00+05:30", allDay: false },
  ],
};

describe("intentUnclearOptions", () => {
  it("offers Keep note + the classifier's top two non-note intents", () => {
    expect(intentUnclearOptions({ intent: "reminder", alternative: "smalltalk" }).map((o) => o.id)).toEqual([
      "keep",
      "reminder",
      "chat",
    ]);
    expect(intentUnclearOptions({ intent: "smalltalk", alternative: "question" }).map((o) => o.label)).toEqual([
      "Keep note",
      "Just chatting",
      "Search memory",
    ]);
  });

  it("fills from the default order when save_note is one of the two", () => {
    expect(intentUnclearOptions({ intent: "save_note", alternative: "smalltalk" }).map((o) => o.id)).toEqual([
      "keep",
      "chat",
      "search",
    ]);
    expect(intentUnclearOptions({ intent: "save_note", alternative: "save_note" }).map((o) => o.id)).toEqual([
      "keep",
      "search",
      "reminder",
    ]);
  });

  it("always fits in 3 reply buttons", () => {
    const opts = intentUnclearOptions({ intent: "question", alternative: "reminder" });
    expect(renderQuestion("q", INTENT_UNCLEAR_QUESTION, opts).mode).toBe("buttons");
  });
});

describe("offerReminderSpec", () => {
  it("asks with Add reminder / No thanks and keeps the reminder in context", () => {
    const spec = offerReminderSpec({ inboundMessageId: "in", itemId: "it", reminders: [reminder] }, TZ);
    expect(spec).toEqual({
      kind: "offer_reminder",
      question: "📅 Found a date: Sat 19 Dec, 6:00 PM. Add it to your Google Calendar?",
      options: [
        { id: "yes", label: "Add reminder" },
        { id: "no", label: "No thanks" },
      ],
      context: { inboundMessageId: "in", itemId: "it", reminders: [reminder] },
    });
  });

  const proposal = { title: "Submit research proposal", startAt: "2026-12-15T00:00:00+05:30", allDay: true };
  const movies = { title: "Movies", startAt: "2026-12-18T00:00:00+05:30", allDay: true };
  const multi = offerReminderSpec({ inboundMessageId: "in", itemId: "it", reminders: [proposal, movies] }, TZ);

  it("two dates: lists them with their own titles, then Add all / 1 only / 2 only / No thanks", () => {
    expect(multi.question).toBe("📅 Found 2 dates:\n1) Submit research proposal — Tue 15 Dec\n2) Movies — Fri 18 Dec\nAdd to your calendar?");
    expect(multi.options).toEqual([
      { id: "yes", label: "Add all" },
      { id: "r1", label: "1 only" },
      { id: "r2", label: "2 only" },
      { id: "no", label: "No thanks" },
    ]);
    expect(multi.context).toEqual({ inboundMessageId: "in", itemId: "it", reminders: [proposal, movies] });
  });

  it("Telegram shows the 4 options as buttons; WhatsApp (3 buttons) falls back to a numbered list", () => {
    expect(renderQuestion("q", multi.question, multi.options, 8)).toMatchObject({ mode: "buttons" });
    const whatsapp = renderQuestion("q", multi.question, multi.options, MAX_BUTTONS);
    expect(whatsapp).toEqual({
      mode: "text",
      body: `${multi.question}\n1) Add all\n2) 1 only\n3) 2 only\n4) No thanks\nReply with a number, or *skip*.`,
    });
  });

  it("offers at most 3 dates", () => {
    const four = ["15", "16", "17", "18"].map((d) => ({ ...proposal, title: `T${d}`, startAt: `2026-12-${d}T00:00:00+05:30` }));
    const spec = offerReminderSpec({ inboundMessageId: "in", itemId: "it", reminders: four }, TZ);
    expect(spec.question).toMatch(/^📅 Found 3 dates:/);
    expect(spec.options.map((o) => o.id)).toEqual(["yes", "r1", "r2", "r3", "no"]);
    expect(offeredReminders(spec.context)).toHaveLength(3);
  });

  it("chosenReminders: yes = all, r<n> = that one, anything else = none; old one-date contexts still work", () => {
    const c = { reminders: [proposal, movies] };
    expect(chosenReminders(c, "yes")).toEqual([proposal, movies]);
    expect(chosenReminders(c, "r2")).toEqual([movies]);
    expect(chosenReminders(c, "r3")).toEqual([]);
    expect(chosenReminders(c, "no")).toEqual([]);
    expect(chosenReminders({ reminder }, "yes")).toEqual([reminder]);
  });
});

describe("datePickSpec", () => {
  it("labels options itself (fits a button) and keeps candidates by option id", () => {
    const spec = datePickSpec(
      { inboundMessageId: "in", itemId: "it", title: "Exam", originalText: "exam on the 5th" },
      dateQuestion,
      TZ,
    );
    expect(spec.question).toBe("Which 5th do you mean?\nTap an option or type a date (e.g. 'June' or '20 Jan').");
    expect(spec.options).toEqual([
      { id: "d1", label: "Tue 5 Jan" },
      { id: "d2", label: "Fri 5 Feb, 8:00 PM" },
    ]);
    expect(spec.context).toEqual({
      inboundMessageId: "in",
      itemId: "it",
      title: "Exam",
      originalText: "exam on the 5th",
      candidates: {
        d1: { startAt: "2027-01-05T00:00:00+05:30", allDay: true },
        d2: { startAt: "2027-02-05T20:00:00+05:30", allDay: false },
      },
    });
    for (const o of spec.options) expect(o.label.length).toBeLessThanOrEqual(20);
  });
});

describe("needsLinkNote", () => {
  it("asks only for a link with nothing readable and no note", () => {
    const unreadable = { sourceUrl: "https://x.com/a", notice: "Couldn't open that page — saved the link with your note." };
    expect(needsLinkNote(unreadable, "")).toBe(true);
    expect(needsLinkNote(unreadable, "  ")).toBe(true);
    expect(needsLinkNote(unreadable, "cafe from the trip")).toBe(false);
    expect(needsLinkNote({ sourceUrl: "https://x.com/a", notice: null }, "")).toBe(false);
    expect(needsLinkNote({ sourceUrl: null, notice: "x" }, "")).toBe(false);
  });
});

describe("followUpQuestion", () => {
  const base = {
    inboundMessageId: "in",
    itemId: "it",
    text: "dentist",
    timezone: TZ,
    intent: { intent: "reminder" as const, alternative: "save_note" as const },
    askIntent: false,
    linkNote: { needed: false, hint: null },
    dateQuestions: [],
    suggestedReminders: [],
  };

  it("asks nothing when there is nothing to ask", () => {
    expect(followUpQuestion(base)).toBeNull();
  });

  it("asks at most one question, in priority order", () => {
    const all = { ...base, askIntent: true, linkNote: { needed: true, hint: null }, dateQuestions: [dateQuestion], suggestedReminders: [reminder] };
    expect(followUpQuestion(all)?.kind).toBe("intent_unclear");
    expect(followUpQuestion({ ...all, askIntent: false })?.kind).toBe("link_note");
    expect(followUpQuestion({ ...all, askIntent: false, linkNote: { needed: false, hint: null } })?.kind).toBe("date_pick");
    expect(followUpQuestion({ ...base, suggestedReminders: [reminder] })?.kind).toBe("offer_reminder");
  });

  it("one ambiguous + one clear date: asks the ambiguous one first, naming it", () => {
    const q = followUpQuestion({ ...base, dateQuestions: [dateQuestion], suggestedReminders: [reminder] });
    expect(q?.kind).toBe("date_pick");
    expect(q?.question).toMatch(/^📅 Exam — Which 5th do you mean\?/);
    expect(q?.context).toMatchObject({ title: "Exam", multipleDates: true });
    expect(q?.context).not.toHaveProperty("pending");
  });

  it("two ambiguous dates: asks one at a time, the second waits in the first's context", () => {
    const second = { ...dateQuestion, title: "Fees" };
    const q = followUpQuestion({ ...base, dateQuestions: [dateQuestion, second] });
    expect(q?.context).toMatchObject({ title: "Exam", pending: [second], multipleDates: true });
  });

  it("stores the original text for date_pick, so a typed answer can be combined with it", () => {
    expect(followUpQuestion({ ...base, dateQuestions: [dateQuestion] })?.context).toMatchObject({ originalText: "dentist", title: "Exam" });
    // One date: the question doesn't need to say which.
    expect(followUpQuestion({ ...base, dateQuestions: [dateQuestion] })?.context).not.toHaveProperty("multipleDates");
  });

  it("stores the original text for intent_unclear and the hint for link_note", () => {
    expect(followUpQuestion({ ...base, askIntent: true })?.context).toEqual({ inboundMessageId: "in", itemId: "it", text: "dentist" });
    const link = followUpQuestion({ ...base, linkNote: { needed: true, hint: "Instagram" } });
    expect(link).toMatchObject({ question: LINK_NOTE_QUESTION, options: [], context: { hint: "Instagram" } });
  });
});

describe("nextDateQuestion", () => {
  const c = { inboundMessageId: "in", itemId: "it", originalText: "exam on the 5th, fees on the 9th" };
  it("asks the next pending date, else offers every date on the item", () => {
    const second = { ...dateQuestion, title: "Fees" };
    expect(nextDateQuestion({ ...c, pending: [second] }, [reminder], TZ)?.context).toMatchObject({ title: "Fees", multipleDates: true });
    expect(nextDateQuestion({ ...c, pending: [] }, [reminder], TZ)?.question).toBe(
      "📅 Got it: Sat 19 Dec, 6:00 PM. Add it to your Google Calendar?",
    );
    expect(nextDateQuestion(c, [], TZ)).toBeNull();
  });
});

describe("voice_check", () => {
  const base = { inboundMessageId: "in-1", itemId: "item-1", title: "Electricity bill", dateQuestions: [], suggestedReminders: [] };
  const long = "Remind me to pay the electricity bill of two thousand four hundred rupees before the twentieth of January please, it is urgent";

  it("quotes the first 120 characters and offers Looks right / I'll type it as yes/no", () => {
    const spec = voiceCheckSpec({ ...base, transcript: long });
    expect(spec.kind).toBe("voice_check");
    expect(spec.question).toMatch(/^🎙 I heard: ".{119}…" — is that right\?$/u);
    expect(spec.options).toEqual(VOICE_CHECK_OPTIONS);
    expect(VOICE_CHECK_OPTIONS.map((o) => o.label)).toEqual(["Looks right", "I'll type it"]);
    expect(spec.context).toMatchObject({ stage: "confirm", itemId: "item-1" });
    const rendered = renderQuestion("q", spec.question, spec.options);
    expect(rendered.mode).toBe("buttons");
  });

  it("doesn't add … to a short transcript", () => {
    expect(voiceCheckSpec({ ...base, transcript: "buy milk" }).question).toBe('🎙 I heard: "buy milk" — is that right?');
    expect(heardLine("buy\nmilk")).toBe('🎙 Heard: "buy milk"');
  });

  it("the retype step is a free-text question taken verbatim", () => {
    const confirm = voiceCheckSpec({ ...base, transcript: "x" });
    const retype = voiceRetypeSpec(confirm.context as VoiceCheckContext);
    expect(retype.options).toEqual([]);
    expect(retype.context).toMatchObject({ stage: "retype", itemId: "item-1" });
    expect(takesTextVerbatim(retype)).toBe(true);
    expect(takesTextVerbatim(confirm)).toBe(false);
    expect(takesTextVerbatim({ kind: "link_note", options: [], context: {} })).toBe(false);
  });

  it("after confirming, asks the date question the voice note would have asked, else the reminder offer", () => {
    const ctx = { ...base, stage: "confirm" as const, transcript: "pay bill by the 5th" };
    expect(voiceConfirmedFollowUp({ ...ctx, dateQuestions: [dateQuestion] }, TZ)?.kind).toBe("date_pick");
    expect(voiceConfirmedFollowUp({ ...ctx, suggestedReminders: [reminder] }, TZ)?.kind).toBe("offer_reminder");
    expect(voiceConfirmedFollowUp(ctx, TZ)).toBeNull();
  });
});
