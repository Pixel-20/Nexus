import { describe, expect, it } from "vitest";
import {
  applyBareHourGuard,
  applyDateGuards,
  findBareHour,
  findWeekdayMentions,
  type GuardInput,
  sameDayCandidates,
  upcomingDays,
  zonedIso,
} from "./date-guards";

const TZ = "Asia/Kolkata";
/** Sunday 13 Dec 2026, 10:00 IST. */
const NOW = new Date("2026-12-13T10:00:00+05:30");

const reminder = (startAt: string, allDay = false) => ({ title: "Thing", startAt, allDay });
const run = (text: string, r: GuardInput["suggestedReminder"], now = NOW) =>
  applyDateGuards({ text, suggestedReminder: r, dateQuestion: null }, now, TZ);
const optionTimes = (res: ReturnType<typeof run>) => res.dateQuestion?.options.map((o) => [o.startAt, o.allDay]);

describe("eval cases (from real Gemini output)", () => {
  it("#7 'next Monday at 5pm' said on Sunday: 14 Dec or 21 Dec, keeping 5 PM", () => {
    const res = run("dentist appointment next Monday at 5pm", reminder("2026-12-21T17:00:00+05:30"));
    expect(res.guard).toBe("next_weekday_soon");
    expect(res.suggestedReminder).toBeNull();
    expect(optionTimes(res)).toEqual([
      ["2026-12-14T17:00:00+05:30", false],
      ["2026-12-21T17:00:00+05:30", false],
    ]);
    // Same question if the model had picked the nearer Monday.
    expect(optionTimes(run("dentist appointment next Monday at 5pm", reminder("2026-12-14T17:00:00+05:30")))).toEqual(optionTimes(res));
  });

  it("#8 'Sunday brunch' said on a Sunday: today or next Sunday", () => {
    for (const picked of ["2026-12-20T00:00:00+05:30", "2026-12-13T00:00:00+05:30"]) {
      const res = run("Sunday brunch with Riya", reminder(picked, true));
      expect(res.guard).toBe("today_weekday");
      expect(res.dateQuestion?.question).toBe("Today or next Sunday?");
      expect(res.dateQuestion?.options.map((o) => o.label)).toEqual(["Today Sun 13 Dec", "Next Sunday Sun 20 Dec"]);
      expect(optionTimes(res)).toEqual([
        ["2026-12-13T00:00:00+05:30", true],
        ["2026-12-20T00:00:00+05:30", true],
      ]);
    }
  });

  it("#11 'tomorrow at 8': 8:00 AM or 8:00 PM tomorrow", () => {
    for (const r of [reminder("2026-12-14T08:00:00+05:30"), reminder("2026-12-14T20:00:00+05:30"), reminder("2026-12-14T00:00:00+05:30", true)]) {
      const res = run("team meeting tomorrow at 8", r);
      expect(res.guard).toBe("bare_hour");
      expect(res.dateQuestion?.options.map((o) => o.label)).toEqual(["8:00 AM", "8:00 PM"]);
      expect(optionTimes(res)).toEqual([
        ["2026-12-14T08:00:00+05:30", false],
        ["2026-12-14T20:00:00+05:30", false],
      ]);
    }
  });
});

describe("no question when the time or day is clear", () => {
  it.each([
    ["meeting tomorrow at 18:00", "2026-12-14T18:00:00+05:30"],
    ["call Raj tomorrow 8pm", "2026-12-14T20:00:00+05:30"],
    ["call Raj tomorrow at 8 p.m.", "2026-12-14T20:00:00+05:30"],
    ["kal subah 8 baje gym", "2026-12-14T08:00:00+05:30"],
    ["kal shaam 7 baje party", "2026-12-14T19:00:00+05:30"],
    ["standup tomorrow at 8:30", "2026-12-14T08:30:00+05:30"],
    ["dinner tomorrow evening at 8", "2026-12-14T20:00:00+05:30"],
    ["try the new Kafka course on Saturday", "2026-12-19T00:00:00+05:30"],
    ["next Friday: submit report", "2026-12-18T00:00:00+05:30"],
    ["next Sunday brunch", "2026-12-20T00:00:00+05:30"],
    ["call mom tomorrow", "2026-12-14T00:00:00+05:30"],
  ])("%s", (text, startAt) => {
    const r = reminder(startAt, startAt.endsWith("T00:00:00+05:30"));
    expect(run(text, r)).toEqual({ suggestedReminder: r, dateQuestion: null, guard: null });
  });
});

describe("edge cases", () => {
  it("'this Sunday' said on Sunday asks today or next week", () => {
    expect(run("this Sunday: clean the balcony", reminder("2026-12-13T00:00:00+05:30", true)).guard).toBe("today_weekday");
  });

  it("Hinglish weekdays: 'ravivar' on Sunday, 'agle somvar' on Sunday", () => {
    expect(run("ravivar ko brunch", reminder("2026-12-20T00:00:00+05:30", true)).guard).toBe("today_weekday");
    expect(run("agle somvar doctor", reminder("2026-12-21T00:00:00+05:30", true)).guard).toBe("next_weekday_soon");
  });

  it("'next Tuesday' 2 days away is ambiguous; 'next Wednesday' 3 days away is not", () => {
    expect(run("next Tuesday: dentist", reminder("2026-12-15T00:00:00+05:30", true)).guard).toBe("next_weekday_soon");
    expect(run("next Wednesday: dentist", reminder("2026-12-16T00:00:00+05:30", true)).guard).toBeNull();
  });

  it("'8 baje' alone is a bare hour", () => {
    expect(run("kal 8 baje gym", reminder("2026-12-14T08:00:00+05:30")).guard).toBe("bare_hour");
  });

  it("'at 12' means midnight or noon", () => {
    expect(optionTimes(run("lunch tomorrow at 12", reminder("2026-12-14T12:00:00+05:30")))).toEqual([
      ["2026-12-14T00:00:00+05:30", false],
      ["2026-12-14T12:00:00+05:30", false],
    ]);
  });

  it("'I am' doesn't count as am", () => {
    expect(run("I am meeting Raj tomorrow at 8", reminder("2026-12-14T08:00:00+05:30")).guard).toBe("bare_hour");
  });

  it("with only one option still in the future, that becomes the reminder", () => {
    // 10:00 now: today 8 AM has passed, so "at 8" today can only be 8 PM.
    const res = run("call the bank today at 8", reminder("2026-12-13T08:00:00+05:30"));
    expect(res).toEqual({ suggestedReminder: reminder("2026-12-13T20:00:00+05:30"), dateQuestion: null, guard: "bare_hour" });
  });

  it("with no option in the future, the model's reminder is left for later checks", () => {
    const late = new Date("2026-12-13T21:00:00+05:30");
    const r = reminder("2026-12-13T20:00:00+05:30");
    expect(run("call the bank today at 8", r, late)).toEqual({ suggestedReminder: r, dateQuestion: null, guard: null });
  });

  it("never invents a date when the model found none", () => {
    for (const text of ["Sunday brunch with Riya", "next Monday dentist", "meeting at 8"]) {
      expect(run(text, null)).toEqual({ suggestedReminder: null, dateQuestion: null, guard: null });
    }
  });

  it("leaves a question the model already asked alone", () => {
    const dq = { question: "Which 5th?", options: [] };
    const r = reminder("2026-12-14T08:00:00+05:30");
    expect(applyDateGuards({ text: "meeting at 8", suggestedReminder: r, dateQuestion: dq }, NOW, TZ)).toEqual({
      suggestedReminder: r,
      dateQuestion: dq,
      guard: null,
    });
  });

  it("a weekday that doesn't match the model's date doesn't trigger", () => {
    // Says Sunday, but the model's reminder is for Wednesday (some other date in the text).
    expect(run("Sunday chat: deadline is 16 Dec", reminder("2026-12-16T00:00:00+05:30", true)).guard).toBeNull();
  });
});

describe("text helpers", () => {
  it("findBareHour", () => {
    expect(findBareHour("at 8")).toBe(8);
    expect(findBareHour("@ 7 tomorrow")).toBe(7);
    expect(findBareHour("10 baje")).toBe(10);
    expect(findBareHour("at 8 o'clock")).toBe(8);
    expect(findBareHour("at 18:00")).toBeNull();
    expect(findBareHour("at 08:00")).toBeNull();
    expect(findBareHour("at 8pm")).toBeNull();
    expect(findBareHour("at 8 AM")).toBeNull();
    expect(findBareHour("kal subah 8 baje")).toBeNull();
    expect(findBareHour("tonight at 9")).toBeNull();
    expect(findBareHour("buy 8 eggs")).toBeNull();
    expect(findBareHour("at 13")).toBeNull();
    expect(findBareHour("submit by 8 Dec")).toBeNull();
    expect(findBareHour("by 8 December")).toBeNull();
    expect(findBareHour("by 8/12")).toBeNull();
    expect(findBareHour("by 8th")).toBeNull();
    expect(findBareHour("at 8 tomorrow")).toBe(8);
  });

  it("findWeekdayMentions", () => {
    expect(findWeekdayMentions("next Monday and this fri")).toEqual(
      expect.arrayContaining([
        { weekday: 1, qualifier: "next" },
        { weekday: 5, qualifier: "this" },
      ]),
    );
    expect(findWeekdayMentions("shaniwar ko movie")).toEqual([{ weekday: 6, qualifier: null }]);
    expect(findWeekdayMentions("the sun is out; we sat down")).toEqual([]);
  });

  it("upcomingDays lists the next 7 days", () => {
    expect(upcomingDays(NOW, TZ)).toBe("Mon 14 Dec, Tue 15 Dec, Wed 16 Dec, Thu 17 Dec, Fri 18 Dec, Sat 19 Dec, Sun 20 Dec");
    // Late evening UTC is already the next day in India.
    expect(upcomingDays(new Date("2026-12-12T20:00:00Z"), TZ).startsWith("Mon 14 Dec")).toBe(true);
  });

  it("zonedIso uses the zone's offset on that date (DST aware)", () => {
    expect(zonedIso("2026-12-14", 8, 0, TZ)).toBe("2026-12-14T08:00:00+05:30");
    expect(zonedIso("2026-07-01", 20, 30, "America/New_York")).toBe("2026-07-01T20:30:00-04:00");
    expect(zonedIso("2026-12-01", 20, 30, "America/New_York")).toBe("2026-12-01T20:30:00-05:00");
    expect(zonedIso("2026-12-01", 9, 0, "UTC")).toBe("2026-12-01T09:00:00+00:00");
  });
});

describe("applyBareHourGuard (round 2 after a day was picked)", () => {
  const monday8 = { title: "Dentist", startAt: "2026-12-14T08:00:00+05:30", allDay: false };

  it("asks 8 AM or 8 PM on the picked day", () => {
    const r = applyBareHourGuard("dentist next Monday at 8", monday8, NOW, TZ);
    expect(r.guard).toBe("bare_hour");
    expect(r.suggestedReminder).toBeNull();
    expect(r.dateQuestion?.options.map((o) => o.startAt)).toEqual(["2026-12-14T08:00:00+05:30", "2026-12-14T20:00:00+05:30"]);
  });

  it("leaves a settled time alone", () => {
    expect(applyBareHourGuard("dentist next Monday at 8pm", monday8, NOW, TZ)).toEqual({ suggestedReminder: monday8, dateQuestion: null, guard: null });
    expect(applyBareHourGuard("", monday8, NOW, TZ).guard).toBeNull();
  });

  it("picks the only future option on today's date", () => {
    const today8 = { title: "Call", startAt: "2026-12-13T08:00:00+05:30", allDay: false };
    const r = applyBareHourGuard("call the bank today at 8", today8, NOW, TZ);
    expect(r.dateQuestion).toBeNull();
    expect(r.suggestedReminder?.startAt).toBe("2026-12-13T20:00:00+05:30");
  });
});

describe("sameDayCandidates", () => {
  it("tells a time question from a day question", () => {
    expect(sameDayCandidates([{ startAt: "2026-12-14T08:00:00+05:30" }, { startAt: "2026-12-14T20:00:00+05:30" }], TZ)).toBe(true);
    expect(sameDayCandidates([{ startAt: "2026-12-14T08:00:00+05:30" }, { startAt: "2026-12-21T08:00:00+05:30" }], TZ)).toBe(false);
  });
});
