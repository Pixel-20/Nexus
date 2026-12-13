import { localDate } from "@/lib/calendar/event";
import type { SuggestedReminder } from "@/lib/db/schema";

/**
 * Deterministic date guards, applied after the model has proposed a date.
 * The lite model is unreliable at weekday arithmetic and at noticing a
 * missing am/pm, so code decides when a date is ambiguous. Each guard can
 * only turn the model's suggested_reminder into a two-option date question;
 * none invents a date when the model found none. Pure: `now` and the time
 * zone are always passed in. Shared with Phase 7's parseReminder.
 */

export type DateOption = { label: string; startAt: string; allDay: boolean };
export type GuardDateQuestion = { question: string; options: DateOption[] };
export type GuardName = "today_weekday" | "next_weekday_soon" | "bare_hour";

export type GuardInput = {
  /** The user's own words (and other text the date came from). */
  text: string;
  suggestedReminder: SuggestedReminder | null;
  dateQuestion: GuardDateQuestion | null;
};
export type GuardResult = {
  suggestedReminder: SuggestedReminder | null;
  dateQuestion: GuardDateQuestion | null;
  /** Which guard changed the result, for logs. */
  guard: GuardName | null;
};

const DAY_MS = 24 * 60 * 60 * 1000;
/** "next <weekday>" is ambiguous when the nearest one is at most this many days away. */
export const NEXT_WEEKDAY_AMBIGUOUS_DAYS = 2;

export const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;

// ---------- calendar arithmetic (dates as "YYYY-MM-DD") ----------

export function addDays(isoDate: string, days: number): string {
  return new Date(Date.parse(`${isoDate}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** 0 = Sunday … 6 = Saturday. */
export function weekdayOf(isoDate: string): number {
  return new Date(`${isoDate}T00:00:00Z`).getUTCDay();
}

/** The UTC offset of `timeZone` at `instant`, in minutes (+330 for Asia/Kolkata). */
function offsetMinutes(instant: Date, timeZone: string): number {
  const name =
    new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" })
      .formatToParts(instant)
      .find((p) => p.type === "timeZoneName")?.value ?? "GMT";
  const m = /GMT([+-])(\d{1,2})(?::?(\d{2}))?/.exec(name);
  if (!m) return 0;
  return (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] ?? 0));
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Local date + time in `timeZone` as ISO 8601 with that zone's offset, e.g. "2026-12-14T20:00:00+05:30". */
export function zonedIso(isoDate: string, hour: number, minute: number, timeZone: string): string {
  const [y, mo, d] = isoDate.split("-").map(Number);
  const guess = Date.UTC(y, mo - 1, d, hour, minute);
  // Twice, so a DST change between the guess and the real instant is picked up.
  let offset = offsetMinutes(new Date(guess), timeZone);
  offset = offsetMinutes(new Date(guess - offset * 60_000), timeZone);
  const abs = Math.abs(offset);
  return `${isoDate}T${pad(hour)}:${pad(minute)}:00${offset < 0 ? "-" : "+"}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** Local date and time of day of `d` in `timeZone`. */
export function localParts(d: Date, timeZone: string): { date: string; hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return { date: localDate(d, timeZone), hour: get("hour"), minute: get("minute") };
}

/** "Mon 14 Dec" for a "YYYY-MM-DD" date. */
export function shortDayLabel(isoDate: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" })
    .format(new Date(`${isoDate}T12:00:00Z`))
    .replace(",", "");
}

/** "Mon 14 Dec, Tue 15 Dec, …": the `days` days after today, for the prompt. */
export function upcomingDays(now: Date, timeZone: string, days = 7): string {
  const today = localDate(now, timeZone);
  return Array.from({ length: days }, (_, i) => shortDayLabel(addDays(today, i + 1))).join(", ");
}

// ---------- reading the text ----------

/** English names and common abbreviations, and Hindi/Hinglish "-vaar" names (somvar, shaniwar, itwaar …). */
const WEEKDAY_PATTERNS: readonly string[] = [
  "sunday|ravi[vw]aa?r|it[vw]aa?r|et[vw]aa?r",
  "monday|mon|som[vw]aa?r",
  "tuesday|tues|tue|mangal[vw]aa?r",
  "wednesday|weds|budh[vw]aa?r",
  "thursday|thurs|thur|thu|guru[vw]aa?r|veer[vw]aa?r|brihaspati[vw]aa?r",
  "friday|fri|shukra?[vw]aa?r",
  "saturday|shani[vw]aa?r",
];

export type WeekdayMention = { weekday: number; qualifier: "next" | "this" | null };

const QUALIFIERS: Record<string, WeekdayMention["qualifier"]> = {
  next: "next",
  agle: "next",
  agla: "next",
  this: "this",
  is: "this",
  coming: "this",
  upcoming: "this",
};

/** Every weekday the text names, with "next" / "this" (or Hinglish "agle" / "is") if it comes right before. */
export function findWeekdayMentions(text: string): WeekdayMention[] {
  const out: WeekdayMention[] = [];
  WEEKDAY_PATTERNS.forEach((names, weekday) => {
    const re = new RegExp(`(?:\\b(next|agle|agla|this|is|coming|upcoming)\\s+)?\\b(?:${names})\\b`, "gi");
    for (const m of text.matchAll(re)) {
      out.push({ weekday, qualifier: m[1] ? QUALIFIERS[m[1].toLowerCase()] : null });
    }
  });
  return out;
}

/** Words that settle am/pm (English and Hinglish). */
const TIME_OF_DAY_CLUES =
  /\b(morning|afternoon|evening|night|tonight|noon|midnight|subah|subha|dopahar|dopehar|shaam|sham|raat)\b/i;
/** am/pm right after a number ("8pm", "8 a.m."). A lone "am" is not checked: "I am" is too common. */
const AM_PM = /\d\s*(?:am|pm|a\.m\.?|p\.m\.?)(?![a-z])/i;
/** A 24-hour clock time: 13:00–23:59, or a leading zero ("08:00"). */
const TWENTY_FOUR_HOUR = /\b(?:1[3-9]|2[0-3]|0\d):[0-5]\d\b/;
/** "at 8", "@8", "around 8", "by 8", "8 baje", "8 o'clock" — not "8:30", "8.30", "8pm", "by 8 Dec" or "by 8/12". */
const BARE_HOUR = [
  /(?:\b(?:at|around|by|till|until)\s+|@\s*)(1[0-2]|0?[1-9])\b(?![:./-]\d)(?!\s*(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b)/i,
  /(?:^|[^\d:.])(1[0-2]|0?[1-9])\s*(?:baje|bje|baj|o'?\s?clock)\b/i,
];

/** The hour (1–12) of a bare "at 8" / "8 baje" with nothing saying am or pm; null otherwise. */
export function findBareHour(text: string): number | null {
  return findBareHours(text)[0] ?? null;
}

/** Every bare hour in the text (see findBareHour), in pattern order; [] when anything settles am/pm. */
export function findBareHours(text: string): number[] {
  if (AM_PM.test(text) || TWENTY_FOUR_HOUR.test(text) || TIME_OF_DAY_CLUES.test(text)) return [];
  const hours: number[] = [];
  for (const re of BARE_HOUR) {
    for (const m of text.matchAll(new RegExp(re.source, `${re.flags}g`))) {
      const hour = Number(m[1]);
      if (!hours.includes(hour)) hours.push(hour);
    }
  }
  return hours;
}

// ---------- the guards ----------

/**
 * multipleDates: the text holds several dates, each guarded on its own. Then
 * a bare hour only applies to a timed date at that hour (8:00 or 20:00 for
 * "at 8"), never to an all-day one: which date it belongs to is unknown.
 */
type Ctx = { now: Date; timeZone: string; multipleDates?: boolean };
export type GuardOptions = { multipleDates?: boolean };

/** The reminder moved to another day, keeping its time of day (or all-day). */
function onDay(reminder: SuggestedReminder, isoDate: string, timeZone: string): Pick<DateOption, "startAt" | "allDay"> {
  if (reminder.allDay) return { startAt: zonedIso(isoDate, 0, 0, timeZone), allDay: true };
  const { hour, minute } = localParts(new Date(reminder.startAt), timeZone);
  return { startAt: zonedIso(isoDate, hour, minute, timeZone), allDay: false };
}

/** The reminder's local day as an all-day date (no time guessed); null for an unreadable startAt. */
export function allDayOf(reminder: SuggestedReminder, timeZone: string): SuggestedReminder | null {
  const day = reminderDate(reminder, timeZone);
  return day ? { ...reminder, startAt: zonedIso(day, 0, 0, timeZone), allDay: true } : null;
}

function reminderDate(reminder: SuggestedReminder, timeZone: string): string | null {
  const start = new Date(reminder.startAt);
  return Number.isNaN(start.getTime()) ? null : localDate(start, timeZone);
}

function isFuture(option: Pick<DateOption, "startAt" | "allDay">, { now, timeZone }: Ctx): boolean {
  const start = new Date(option.startAt);
  if (option.allDay) return localDate(start, timeZone) >= localDate(now, timeZone);
  return start.getTime() > now.getTime();
}

/**
 * a) The text names a weekday that is today ("Sunday brunch", said on a
 * Sunday; also "this Sunday"): today, or a week later? Only when the model's
 * date is one of those two days. "next <today's weekday>" is not ambiguous.
 */
export function guardTodayWeekday(text: string, reminder: SuggestedReminder, ctx: Ctx): GuardDateQuestion | null {
  const today = localDate(ctx.now, ctx.timeZone);
  const todayWeekday = weekdayOf(today);
  const mentioned = findWeekdayMentions(text).some((m) => m.weekday === todayWeekday && m.qualifier !== "next");
  if (!mentioned) return null;
  const nextWeek = addDays(today, 7);
  if (![today, nextWeek].includes(reminderDate(reminder, ctx.timeZone) ?? "")) return null;
  const name = WEEKDAY_NAMES[todayWeekday];
  return {
    question: `Today or next ${name}?`,
    options: [
      { label: `Today ${shortDayLabel(today)}`, ...onDay(reminder, today, ctx.timeZone) },
      { label: `Next ${name} ${shortDayLabel(nextWeek)}`, ...onDay(reminder, nextWeek, ctx.timeZone) },
    ],
  };
}

/**
 * b) "next Monday" said when the nearest Monday is 1–2 days away: that one,
 * or the one a week later? Only when the model's date is one of those two.
 */
export function guardNextWeekdaySoon(text: string, reminder: SuggestedReminder, ctx: Ctx): GuardDateQuestion | null {
  const today = localDate(ctx.now, ctx.timeZone);
  const todayWeekday = weekdayOf(today);
  const picked = reminderDate(reminder, ctx.timeZone);
  for (const m of findWeekdayMentions(text)) {
    if (m.qualifier !== "next") continue;
    const ahead = (m.weekday - todayWeekday + 7) % 7 || 7;
    if (ahead > NEXT_WEEKDAY_AMBIGUOUS_DAYS) continue;
    const nearest = addDays(today, ahead);
    const later = addDays(nearest, 7);
    if (picked !== nearest && picked !== later) continue;
    return {
      question: `Which ${WEEKDAY_NAMES[m.weekday]} do you mean?`,
      options: [
        { label: shortDayLabel(nearest), ...onDay(reminder, nearest, ctx.timeZone) },
        { label: shortDayLabel(later), ...onDay(reminder, later, ctx.timeZone) },
      ],
    };
  }
  return null;
}

/**
 * c) A bare hour ("at 8", "8 baje") with no am/pm, no 24-hour time and no
 * morning/evening clue: 8:00 AM or 8:00 PM on the day the model resolved.
 */
export function guardBareHour(text: string, reminder: SuggestedReminder, ctx: Ctx): GuardDateQuestion | null {
  const day = reminderDate(reminder, ctx.timeZone);
  if (!day) return null;
  const hour = ctx.multipleDates ? bareHourOf(text, reminder, ctx.timeZone) : findBareHour(text);
  if (hour === null) return null;
  const amHour = hour % 12; // 12 am = 00:00
  return {
    question: `${hour} in the morning or the evening?`,
    options: [
      { label: `${hour}:00 AM`, startAt: zonedIso(day, amHour, 0, ctx.timeZone), allDay: false },
      { label: `${hour}:00 PM`, startAt: zonedIso(day, amHour + 12, 0, ctx.timeZone), allDay: false },
    ],
  };
}

/** With several dates: the bare hour that matches this timed date's hour (8 for 8:00 or 20:00), else null. */
function bareHourOf(text: string, reminder: SuggestedReminder, timeZone: string): number | null {
  if (reminder.allDay) return null;
  const { hour } = localParts(new Date(reminder.startAt), timeZone);
  return findBareHours(text).find((h) => h % 12 === hour % 12) ?? null;
}

/**
 * Runs the guards in order (a, b, c; the first that fires wins). Nothing
 * happens without a suggested reminder, or if the model already asked. A
 * guard question with one future option left becomes that reminder (e.g.
 * "at 8" said at 10 am today can only mean 8 pm); with none, the model's
 * reminder stands (later checks drop it if it is past).
 */
export function applyDateGuards(input: GuardInput, now: Date, timeZone: string, opts: GuardOptions = {}): GuardResult {
  const unchanged: GuardResult = { suggestedReminder: input.suggestedReminder, dateQuestion: input.dateQuestion, guard: null };
  const reminder = input.suggestedReminder;
  if (!reminder || input.dateQuestion || !input.text.trim()) return unchanged;

  const ctx: Ctx = { now, timeZone, multipleDates: opts.multipleDates };
  const guards: [GuardName, typeof guardTodayWeekday][] = [
    ["today_weekday", guardTodayWeekday],
    ["next_weekday_soon", guardNextWeekdaySoon],
    ["bare_hour", guardBareHour],
  ];
  for (const [name, guard] of guards) {
    const q = guard(input.text, reminder, ctx);
    if (q) return settle(name, q, reminder, ctx) ?? unchanged;
  }
  return unchanged;
}

/** A guard's question → ask (≥2 future options), the one future option, or null (none left). */
function settle(name: GuardName, q: GuardDateQuestion, reminder: SuggestedReminder, ctx: Ctx): GuardResult | null {
  const future = q.options.filter((o) => isFuture(o, ctx));
  if (future.length >= 2) return { suggestedReminder: null, dateQuestion: { ...q, options: future }, guard: name };
  if (future.length === 1) {
    return { suggestedReminder: { ...reminder, startAt: future[0].startAt, allDay: future[0].allDay }, dateQuestion: null, guard: name };
  }
  return null;
}

/**
 * Guard (c) alone, for a date the user just picked from a day question
 * ("next Monday at 8" → which Monday → then 8 AM or 8 PM). Same outcomes as
 * applyDateGuards: a question, the single future option, or unchanged.
 */
export function applyBareHourGuard(
  text: string,
  reminder: SuggestedReminder,
  now: Date,
  timeZone: string,
  opts: GuardOptions = {},
): GuardResult {
  const unchanged: GuardResult = { suggestedReminder: reminder, dateQuestion: null, guard: null };
  const ctx: Ctx = { now, timeZone, multipleDates: opts.multipleDates };
  const q = text.trim() ? guardBareHour(text, reminder, ctx) : null;
  return (q && settle("bare_hour", q, reminder, ctx)) ?? unchanged;
}

/** True when every candidate falls on the same local day: the question was about the time, not the day. */
export function sameDayCandidates(candidates: readonly Pick<DateOption, "startAt">[], timeZone: string): boolean {
  const days = new Set(candidates.map((c) => localParts(new Date(c.startAt), timeZone).date));
  return days.size === 1;
}
