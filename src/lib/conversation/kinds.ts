import type { IntentResult } from "@/lib/ai/intent";
import { clampChars } from "@/lib/ai/prompt";
import type { DateQuestion } from "@/lib/ai/understand";
import { formatReminderTime } from "@/lib/calendar/event";
import type { SuggestedReminder } from "@/lib/db/schema";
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

export type OfferReminderContext = { inboundMessageId: string; itemId: string; reminder: SuggestedReminder };

/** `lead` is "Found a date" after saving, "Got it" after the user picked the date. */
export function offerReminderSpec(ctx: OfferReminderContext, timezone: string, lead = "Found a date"): QuestionSpec {
  const r = ctx.reminder;
  const when = formatReminderTime(new Date(r.startAt), timezone, r.allDay);
  return {
    kind: "offer_reminder",
    question: `📅 ${lead}: ${when}. Add it to your Google Calendar?`,
    options: YES_NO_REMINDER_OPTIONS,
    context: ctx,
  };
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

/** Options "d1".."d3", labelled by us ("Fri 5 Jan, 8:00 PM" fits a 20-char button) rather than by the model. */
export function datePickSpec(
  base: { inboundMessageId: string; itemId: string; title: string; originalText: string },
  dq: DateQuestion,
  timezone: string,
): QuestionSpec {
  const options: QuestionOption[] = [];
  const candidates: Record<string, DateCandidate> = {};
  dq.options.forEach((o, i) => {
    const id = `d${i + 1}`;
    options.push({ id, label: formatReminderTime(new Date(o.startAt), timezone, o.allDay) });
    candidates[id] = { startAt: o.startAt, allDay: o.allDay };
  });
  const context: DatePickContext = { ...base, originalText: base.originalText.slice(0, MAX_ORIGINAL_TEXT_CHARS), candidates };
  return { kind: "date_pick", question: `${dq.question}\n${DATE_TYPE_HINT}`, options, context };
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
  dateQuestion: DateQuestion | null;
  suggestedReminder: SuggestedReminder | null;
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

/** After the transcript is confirmed: the date question it would have asked, else the reminder offer. */
export function voiceConfirmedFollowUp(c: VoiceCheckContext, timezone: string): QuestionSpec | null {
  const base = { inboundMessageId: c.inboundMessageId, itemId: c.itemId };
  if (c.dateQuestion) return datePickSpec({ ...base, title: c.title, originalText: c.transcript }, c.dateQuestion, timezone);
  if (c.suggestedReminder) return offerReminderSpec({ ...base, reminder: c.suggestedReminder }, timezone);
  return null;
}

// ---------- choosing the follow-up after saving ----------

/**
 * At most one question per message. Priority: what the message was
 * (intent_unclear) > what it is about (link_note) > which date (date_pick) >
 * whether to add the date (offer_reminder).
 */
export function followUpQuestion(args: {
  inboundMessageId: string;
  itemId: string;
  text: string;
  timezone: string;
  intent: Pick<IntentResult, "intent" | "alternative"> | null;
  askIntent: boolean;
  linkNote: { needed: boolean; hint: string | null };
  title: string;
  dateQuestion: DateQuestion | null;
  suggestedReminder: SuggestedReminder | null;
}): QuestionSpec | null {
  const base = { inboundMessageId: args.inboundMessageId, itemId: args.itemId };
  if (args.askIntent && args.intent) return intentUnclearSpec({ ...base, text: args.text }, args.intent);
  if (args.linkNote.needed) return linkNoteSpec({ ...base, hint: args.linkNote.hint });
  if (args.dateQuestion) {
    return datePickSpec({ ...base, title: args.title, originalText: args.text }, args.dateQuestion, args.timezone);
  }
  if (args.suggestedReminder) return offerReminderSpec({ ...base, reminder: args.suggestedReminder }, args.timezone);
  return null;
}
