import type { IntentResult } from "@/lib/ai/intent";
import { clampChars } from "@/lib/ai/prompt";
import type { DateQuestion } from "@/lib/ai/understand";
import { formatReminderTime } from "@/lib/calendar/event";
import { MAX_SUGGESTED_REMINDERS, type SuggestedReminder } from "@/lib/db/schema";
import type { IngestSource, NonNoteIntent } from "@/lib/ingest/item";
import type { Question, QuestionOption, QuestionSpec } from "./match";

/**
 * Pure builders for each question kind: the text, options and the context
 * stored with it (everything needed to act on the answer later).
 */

// ---------- intent_unclear ----------

export const INTENT_UNCLEAR_QUESTION = "Saved this as a note. Did you mean something else?";

/** Option id → the intent it stands for ("keep" keeps the note). */
export const INTENT_OPTIONS: Record<"search" | "reminder" | "chat", { label: string; intent: NonNoteIntent }> = {
  search: { label: "Search memory", intent: "question" },
  reminder: { label: "Set reminder", intent: "reminder" },
  chat: { label: "Just chatting", intent: "smalltalk" },
};
const INTENT_TO_OPTION: Record<NonNoteIntent, keyof typeof INTENT_OPTIONS> = {
  question: "search",
  reminder: "reminder",
  smalltalk: "chat",
};
const DEFAULT_INTENT_ORDER: NonNoteIntent[] = ["question", "reminder", "smalltalk"];
export const KEEP_NOTE_OPTION: QuestionOption = { id: "keep", label: "Keep note" };

/** [Keep note] + the two most likely other intents (classifier's pick, its alternative, then default order). */
export function intentUnclearOptions(result: Pick<IntentResult, "intent" | "alternative">): QuestionOption[] {
  const ranked: NonNoteIntent[] = [];
  for (const intent of [result.intent, result.alternative, ...DEFAULT_INTENT_ORDER]) {
    if (intent !== "save_note" && !ranked.includes(intent)) ranked.push(intent);
  }
  return [
    KEEP_NOTE_OPTION,
    ...ranked.slice(0, 2).map((intent) => {
      const id = INTENT_TO_OPTION[intent];
      return { id, label: INTENT_OPTIONS[id].label };
    }),
  ];
}

export type IntentUnclearContext = { inboundMessageId: string; itemId: string; text: string };

export function intentUnclearSpec(
  ctx: IntentUnclearContext,
  result: Pick<IntentResult, "intent" | "alternative">,
): QuestionSpec {
  return { kind: "intent_unclear", question: INTENT_UNCLEAR_QUESTION, options: intentUnclearOptions(result), context: ctx };
}

// ---------- offer_reminder ----------

export const YES_NO_REMINDER_OPTIONS: QuestionOption[] = [
  { id: "yes", label: "Add reminder" },
  { id: "no", label: "No thanks" },
];

export type OfferReminderContext = {
  inboundMessageId: string;
  itemId: string;
  /** The dates offered, in the order shown (option "r<n>" = the n-th). */
  reminders: SuggestedReminder[];
  /** Questions opened before multiple dates held one date here. */
  reminder?: SuggestedReminder;
};

/** The dates an offer_reminder question offered (old questions: the single `reminder`). */
export function offeredReminders(c: Partial<OfferReminderContext>): SuggestedReminder[] {
  if (Array.isArray(c.reminders)) return c.reminders;
  return c.reminder ? [c.reminder] : [];
}

/**
 * The dates the answer picks: "yes" = all of them ("Add all" / "Add reminder"),
 * "r<n>" = the n-th only, anything else (e.g. "no") = none.
 */
export function chosenReminders(c: Partial<OfferReminderContext>, optionId: string): SuggestedReminder[] {
  const offered = offeredReminders(c);
  if (optionId === "yes") return offered;
  const m = /^r([1-9])$/.exec(optionId);
  const one = m ? offered[Number(m[1]) - 1] : undefined;
  return one ? [one] : [];
}

/**
 * One date: "📅 Found a date: Tue 15 Dec. Add it to your Google Calendar?"
 * [Add reminder] [No thanks] (`lead` is "Got it" after the user picked the date).
 * 2–3 dates: a numbered list, "Add to your calendar?" and
 * [Add all] [1 only] [2 only] (…) [No thanks]. More buttons than the channel
 * allows (WhatsApp: 3) are shown as a numbered list by renderQuestion.
 */
export function offerReminderSpec(
  ctx: { inboundMessageId: string; itemId: string; reminders: SuggestedReminder[] },
  timezone: string,
  lead = "Found a date",
): QuestionSpec {
  const reminders = ctx.reminders.slice(0, MAX_SUGGESTED_REMINDERS);
  const context: OfferReminderContext = { inboundMessageId: ctx.inboundMessageId, itemId: ctx.itemId, reminders };
  const when = (r: SuggestedReminder) => formatReminderTime(new Date(r.startAt), timezone, r.allDay);
  if (reminders.length <= 1) {
    const r = reminders[0];
    return {
      kind: "offer_reminder",
      question: `📅 ${lead}: ${r ? when(r) : "no date"}. Add it to your Google Calendar?`,
      options: YES_NO_REMINDER_OPTIONS,
      context,
    };
  }
  const list = reminders.map((r, i) => `${i + 1}) ${oneLine(r.title)} — ${when(r)}`).join("\n");
  return {
    kind: "offer_reminder",
    question: `📅 Found ${reminders.length} dates:\n${list}\nAdd to your calendar?`,
    options: [
      { id: "yes", label: "Add all" },
      ...reminders.map((_, i) => ({ id: `r${i + 1}`, label: `${i + 1} only` })),
      { id: "no", label: "No thanks" },
    ],
    context,
  };
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

// ---------- date_pick ----------

export type DateCandidate = { startAt: string; allDay: boolean };
export type DatePickContext = {
  inboundMessageId: string;
  itemId: string;
  /** Title for the reminder once a date is picked. */
  title: string;
  /** What the user wrote, so a typed answer ("June") can be combined with it ("by the 5th"). */
  originalText?: string;
  candidates: Record<string, DateCandidate>;
  /** Other ambiguous dates from the same message, asked one at a time after this one. */
  pending?: DateQuestion[];
  /** The message has more than one date: the question names which one it is about. */
  multipleDates?: boolean;
  /**
   * Set on the round-2 AM/PM question: the day already chosen, all-day. If the
   * question is skipped, ignored or expires, this goes on the item instead of
   * no date (see SAFE_DEFAULT_ACTIONS.date_pick).
   */
  fallbackDay?: DateCandidate;
};

/** Shown under every date question: the options are suggestions, not the only answers. */
export const DATE_TYPE_HINT = "Tap an option or type a date (e.g. 'June' or '20 Jan').";
/** Enough of the original message to resolve a typed date; it is stored in the question's context. */
export const MAX_ORIGINAL_TEXT_CHARS = 1000;

export type DatePickBase = {
  inboundMessageId: string;
  itemId: string;
  /** This date's own title ("Submit research proposal"). */
  title: string;
  originalText: string;
  pending?: DateQuestion[];
  multipleDates?: boolean;
};

/**
 * Options "d1".."d3", labelled by us ("Fri 5 Jan, 8:00 PM" fits a 20-char button) rather than by the model.
 * With several dates in the message, the question says which one it is about.
 */
export function datePickSpec(base: DatePickBase, dq: Pick<DateQuestion, "question" | "options">, timezone: string): QuestionSpec {
  const options: QuestionOption[] = [];
  const candidates: Record<string, DateCandidate> = {};
  dq.options.forEach((o, i) => {
    const id = `d${i + 1}`;
    options.push({ id, label: formatReminderTime(new Date(o.startAt), timezone, o.allDay) });
    candidates[id] = { startAt: o.startAt, allDay: o.allDay };
  });
  const context: DatePickContext = {
    inboundMessageId: base.inboundMessageId,
    itemId: base.itemId,
    title: base.title,
    originalText: base.originalText.slice(0, MAX_ORIGINAL_TEXT_CHARS),
    candidates,
    ...(base.pending?.length ? { pending: base.pending } : {}),
    ...(base.multipleDates ? { multipleDates: true } : {}),
  };
  const about = base.multipleDates ? `📅 ${base.title.replace(/\s+/g, " ").trim()} — ` : "";
  return { kind: "date_pick", question: `${about}${dq.question}\n${DATE_TYPE_HINT}`, options, context };
}

/**
 * The date follow-up for a saved item: the first ambiguous date as a date_pick
 * (the rest wait in its context, asked one at a time), else the offer for the
 * clear dates, else nothing.
 */
export function dateFollowUp(
  base: { inboundMessageId: string; itemId: string; originalText: string },
  dateQuestions: readonly DateQuestion[],
  reminders: readonly SuggestedReminder[],
  timezone: string,
  lead?: string,
): QuestionSpec | null {
  const [first, ...rest] = dateQuestions;
  if (first) {
    const multipleDates = dateQuestions.length + reminders.length > 1;
    return datePickSpec({ ...base, title: first.title, pending: rest, multipleDates }, first, timezone);
  }
  if (reminders.length > 0) {
    return offerReminderSpec({ inboundMessageId: base.inboundMessageId, itemId: base.itemId, reminders: [...reminders] }, timezone, lead);
  }
  return null;
}

/**
 * After one date of a date_pick is settled (picked, skipped or given up on):
 * the next pending ambiguous date, else the offer for every date now on the item.
 */
export function nextDateQuestion(
  c: Pick<DatePickContext, "inboundMessageId" | "itemId" | "originalText" | "pending">,
  itemDates: readonly SuggestedReminder[],
  timezone: string,
): QuestionSpec | null {
  const base = { inboundMessageId: c.inboundMessageId, itemId: c.itemId, originalText: c.originalText ?? "" };
  const pending = c.pending ?? [];
  const [first, ...rest] = pending;
  if (first) return datePickSpec({ ...base, title: first.title, pending: rest, multipleDates: true }, first, timezone);
  return dateFollowUp(base, [], itemDates, timezone, "Got it");
}

// ---------- link_note ----------

export const LINK_NOTE_QUESTION = "What should I remember about this link?";

export type LinkNoteContext = { inboundMessageId: string; itemId: string; hint: string | null };

/** A link with nothing readable (notice set: unreadable page, Instagram, YouTube metadata only) and no note. */
export function needsLinkNote(source: Pick<IngestSource, "sourceUrl" | "notice">, note: string): boolean {
  return Boolean(source.sourceUrl) && source.notice !== null && note.trim() === "";
}

export function linkNoteSpec(ctx: LinkNoteContext): QuestionSpec {
  return { kind: "link_note", question: LINK_NOTE_QUESTION, options: [], context: ctx };
}

// ---------- voice_check ----------

/** How much of the transcript the question (and the "🎙 Heard" line) quotes. */
export const HEARD_PREVIEW_CHARS = 120;

/** yes/no ids, so a typed "yes" / "no" / "haan" matches without a model call. */
export const VOICE_CHECK_OPTIONS: QuestionOption[] = [
  { id: "yes", label: "Looks right" },
  { id: "no", label: "I'll type it" },
];
export const VOICE_RETYPE_QUESTION = "✍️ Okay — type it out and I'll replace the transcript.";

export type VoiceCheckContext = {
  inboundMessageId: string;
  itemId: string;
  /** confirm: "is that right?"; retype: the next text replaces the transcript. */
  stage: "confirm" | "retype";
  /** Start of the transcript (for a later date question's original text). */
  transcript: string;
  title: string;
  /** The follow-up the transcript would have asked, asked once the user confirms it. */
  dateQuestions: DateQuestion[];
  suggestedReminders: SuggestedReminder[];
};

/** The transcript as one line, cut to `max` characters with "…". */
export function transcriptPreview(transcript: string, max = HEARD_PREVIEW_CHARS): string {
  return clampChars(transcript.replace(/\s+/g, " "), max);
}

/** '🎙 Heard: "…"' line put before every reply to a voice note. */
export function heardLine(transcript: string): string {
  return `🎙 Heard: "${transcriptPreview(transcript)}"`;
}

export function voiceCheckSpec(ctx: Omit<VoiceCheckContext, "stage">): QuestionSpec {
  const context: VoiceCheckContext = { ...ctx, stage: "confirm", transcript: ctx.transcript.slice(0, MAX_ORIGINAL_TEXT_CHARS) };
  return {
    kind: "voice_check",
    question: `🎙 I heard: "${transcriptPreview(ctx.transcript)}" — is that right?`,
    options: VOICE_CHECK_OPTIONS,
    context,
  };
}

/** After "I'll type it": a free-text question whose answer replaces the transcript. */
export function voiceRetypeSpec(ctx: VoiceCheckContext): QuestionSpec {
  return { kind: "voice_check", question: VOICE_RETYPE_QUESTION, options: [], context: { ...ctx, stage: "retype" } };
}

/** A question whose reply is taken as it is (no matching, no model call): voice_check's retype step. */
export function takesTextVerbatim(q: Pick<Question, "kind" | "options" | "context">): boolean {
  return q.kind === "voice_check" && q.options.length === 0 && (q.context as Partial<VoiceCheckContext>).stage === "retype";
}

/** After the transcript is confirmed: the date question(s) it would have asked, else the reminder offer. */
export function voiceConfirmedFollowUp(c: VoiceCheckContext, timezone: string): QuestionSpec | null {
  // Questions opened before multiple dates held single fields.
  const legacy = c as Partial<{ dateQuestion: DateQuestion | null; suggestedReminder: SuggestedReminder | null }>;
  const dateQuestions = c.dateQuestions ?? (legacy.dateQuestion ? [{ ...legacy.dateQuestion, title: legacy.dateQuestion.title ?? c.title }] : []);
  const reminders = c.suggestedReminders ?? (legacy.suggestedReminder ? [legacy.suggestedReminder] : []);
  const base = { inboundMessageId: c.inboundMessageId, itemId: c.itemId, originalText: c.transcript };
  return dateFollowUp(base, dateQuestions, reminders, timezone);
}

// ---------- choosing the follow-up after saving ----------

/**
 * At most one question per message. Priority: what the message was
 * (intent_unclear) > what it is about (link_note) > which date (date_pick,
 * one ambiguous date at a time) > whether to add the dates (offer_reminder).
 */
export function followUpQuestion(args: {
  inboundMessageId: string;
  itemId: string;
  text: string;
  timezone: string;
  intent: Pick<IntentResult, "intent" | "alternative"> | null;
  askIntent: boolean;
  linkNote: { needed: boolean; hint: string | null };
  dateQuestions: readonly DateQuestion[];
  suggestedReminders: readonly SuggestedReminder[];
}): QuestionSpec | null {
  const base = { inboundMessageId: args.inboundMessageId, itemId: args.itemId };
  if (args.askIntent && args.intent) return intentUnclearSpec({ ...base, text: args.text }, args.intent);
  if (args.linkNote.needed) return linkNoteSpec({ ...base, hint: args.linkNote.hint });
  return dateFollowUp({ ...base, originalText: args.text }, args.dateQuestions, args.suggestedReminders, args.timezone);
}
