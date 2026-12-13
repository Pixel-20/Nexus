import { trimTitle } from "@/lib/ai/prompt";
import type { LastList, QuestionOption } from "@/lib/db/schema";

/**
 * Pure helpers for clarifying questions: answer matching, button ids,
 * rendering, safe defaults and list memory. No DB, no AI.
 */

export const QUESTION_KINDS = ["intent_unclear", "offer_reminder", "date_pick", "link_note", "voice_check"] as const;
export type QuestionKind = (typeof QUESTION_KINDS)[number];
export type QuestionStatus = "open" | "answered" | "superseded" | "expired" | "cancelled";
export type { QuestionOption };

/** A question as plain JSON (dates as ISO strings), safe to return from an Inngest step. */
export type Question = {
  id: string;
  userId: string;
  kind: QuestionKind;
  question: string;
  options: QuestionOption[];
  context: Record<string, unknown>;
  status: QuestionStatus;
  /** Ids of the outbound messages that asked it (WhatsApp wamid / Telegram "<chat_id>:<message_id>"). */
  outboundMessageIds: string[];
  rounds: number;
  expiresAt: string;
  createdAt: string;
  resolvedAt: string | null;
};

export type QuestionSpec = {
  kind: QuestionKind;
  question: string;
  options: QuestionOption[];
  context: Record<string, unknown>;
  rounds?: number;
};

export const QUESTION_TTL_MS = 2 * 60 * 60 * 1000;
export const MAX_OPTIONS = 10;
/** WhatsApp's reply-button limit, and the default. Each channel says its own (Channel.maxButtons; Telegram: 8). */
export const MAX_BUTTONS = 3;
export const MAX_BUTTON_TITLE_CHARS = 20;
/** Asking about the same thing at most twice; then the safe default applies. */
export const MAX_ROUNDS = 2;
/** A numbered list can be referred to ("2") for this long. */
export const LIST_MEMORY_MS = 24 * 60 * 60 * 1000;

/** What happens when a question goes unanswered (expired, skipped or superseded). */
export const SAFE_DEFAULT_DESCRIPTIONS: Record<QuestionKind, string> = {
  intent_unclear: "keep the note",
  offer_reminder: "no reminder; the date stays on the item",
  date_pick: "no date (after a day was picked: that day, all-day)",
  link_note: "keep the link as is",
  voice_check: "keep the transcript",
};

// ---------- button ids ----------

/** "<questionId>:<optionId>". Option ids are short ("yes", "d1"), so this stays far below Meta's 256. */
export function encodeButtonId(questionId: string, optionId: string): string {
  return `${questionId}:${optionId}`;
}

const COMPACT_UUID = /^[0-9a-f]{32}$/i;

/**
 * The same id with the question uuid's dashes dropped ("<32 hex>:<optionId>"),
 * for Telegram's 64-byte callback_data. Ids that aren't "<uuid>:…" stay as they are.
 */
export function compactButtonId(id: string): string {
  const at = id.indexOf(":");
  if (at <= 0) return id;
  const questionId = id.slice(0, at);
  const compact = questionId.replace(/-/g, "");
  return COMPACT_UUID.test(compact) && compact.length !== questionId.length ? `${compact}${id.slice(at)}` : id;
}

/** Accepts both "<uuid>:<optionId>" and the compact "<32 hex>:<optionId>"; the question id comes back dashed, lower-case. */
export function decodeButtonId(id: string | null | undefined): { questionId: string; optionId: string } | null {
  if (!id) return null;
  const at = id.indexOf(":");
  if (at <= 0 || at === id.length - 1) return null;
  let questionId = id.slice(0, at);
  if (COMPACT_UUID.test(questionId)) {
    const h = questionId.toLowerCase();
    questionId = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
  return { questionId, optionId: id.slice(at + 1) };
}

/** Button titles are max 20 characters: cut at a word boundary. */
export function shortenButtonTitle(label: string): string {
  return trimTitle(label.replace(/\s+/g, " "), MAX_BUTTON_TITLE_CHARS);
}

// ---------- text answers ----------

const YES_WORDS = new Set(["yes", "y", "ok", "okay", "sure", "haan", "ha", "han", "👍"]);
const NO_WORDS = new Set(["no", "n", "nope", "nahi", "nah", "👎"]);
const SKIP_WORDS = new Set(["skip", "cancel", "nevermind", "never mind", "chhodo"]);

/** Lower-case, trimmed, single-spaced, without trailing punctuation or emoji skin tones. */
export function normalizeAnswerText(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[\u{1F3FB}-\u{1F3FF}️]/gu, "")
    .replace(/\s+/g, " ")
    .replace(/[.!?,]+$/u, "")
    .trim();
}

function parseNumber(text: string): number | null {
  return /^\d{1,2}$/.test(text) ? Number(text) : null;
}

export function isSkipText(text: string): boolean {
  return SKIP_WORDS.has(normalizeAnswerText(text));
}

/**
 * Text that only makes sense as an answer: a bare number, yes/no or skip.
 * While a question is open it goes to the question, never to commands or intent routing.
 */
export function isShortAnswerText(text: string | null | undefined): boolean {
  if (!text) return false;
  const t = normalizeAnswerText(text);
  return parseNumber(t) !== null || YES_WORDS.has(t) || NO_WORDS.has(t) || SKIP_WORDS.has(t);
}

/** Yes/no questions have options with ids "yes" and "no". */
export function isYesNoQuestion(question: Pick<Question, "options">): boolean {
  const ids = question.options.map((o) => o.id);
  return ids.includes("yes") && ids.includes("no");
}

/** "text": a free-text question that takes the reply as it is (voice_check's "type it" step), no model call. */
export type MatchMethod = "button" | "context" | "number" | "label" | "yesno" | "text" | "ai";

export type AnswerMatch =
  | { type: "option"; optionId: string; method: MatchMethod }
  | { type: "skip" }
  | { type: "invalid_number"; max: number }
  /** "yes"/"ok" to a question whose options aren't yes/no: ask for the number, keep the question open. */
  | { type: "pick_number"; max: number }
  /** A bare number to a free-text question: it is the answer, as typed. */
  | { type: "text" }
  /** A button id that does not belong to this question (another question, or not ours). */
  | { type: "wrong_question" }
  | { type: "unknown" };

/**
 * Deterministic answer matching (no AI). Button ids are only accepted when
 * they name THIS question and one of its options. A tap, a number, yes/no or
 * skip never needs the model: only "unknown" goes on to it.
 */
export function matchAnswer(
  question: Pick<Question, "id" | "options">,
  inbound: { text?: string | null; tap?: { data: string | null } | null },
): AnswerMatch {
  const buttonId = inbound.tap?.data;
  if (buttonId) {
    const decoded = decodeButtonId(buttonId);
    if (!decoded || decoded.questionId !== question.id) return { type: "wrong_question" };
    const option = question.options.find((o) => o.id === decoded.optionId);
    return option ? { type: "option", optionId: option.id, method: "button" } : { type: "wrong_question" };
  }

  const raw = inbound.text?.trim();
  if (!raw) return { type: "unknown" };
  const text = normalizeAnswerText(raw);
  if (SKIP_WORDS.has(text)) return { type: "skip" };

  // A free-text question (no options) takes a number as text, like any other reply.
  const n = question.options.length > 0 ? parseNumber(text) : null;
  if (n !== null) {
    if (n >= 1 && n <= question.options.length) {
      return { type: "option", optionId: question.options[n - 1].id, method: "number" };
    }
    return { type: "invalid_number", max: question.options.length };
  }

  const byLabel = question.options.find((o) => {
    const label = normalizeAnswerText(o.label);
    return label === text || normalizeAnswerText(shortenButtonTitle(o.label)) === text;
  });
  if (byLabel) return { type: "option", optionId: byLabel.id, method: "label" };

  if (isYesNoQuestion(question)) {
    if (YES_WORDS.has(text)) return { type: "option", optionId: "yes", method: "yesno" };
    if (NO_WORDS.has(text)) return { type: "option", optionId: "no", method: "yesno" };
    return { type: "unknown" };
  }
  // Other questions: "no" declines (the safe default), "yes" can't say which option.
  if (NO_WORDS.has(text)) return { type: "skip" };
  if (YES_WORDS.has(text)) return question.options.length > 0 ? { type: "pick_number", max: question.options.length } : { type: "skip" };
  if (question.options.length === 0 && parseNumber(text) !== null) return { type: "text" };
  return { type: "unknown" };
}

// ---------- rendering ----------

export type RenderedQuestion =
  | { mode: "buttons"; body: string; buttons: { id: string; title: string }[] }
  | { mode: "text"; body: string };

export const NUMBER_PROMPT = "Reply with a number, or *skip*.";
export const FREE_TEXT_SUFFIX = "(or reply *skip*)";

/** ≤ maxButtons options (the channel's: WhatsApp 3, Telegram 8) → buttons; more → a numbered text list; none → a free-text question. */
export function renderQuestion(
  questionId: string,
  question: string,
  options: QuestionOption[],
  maxButtons: number = MAX_BUTTONS,
): RenderedQuestion {
  if (options.length === 0) {
    const body = question.includes(FREE_TEXT_SUFFIX) ? question : `${question} ${FREE_TEXT_SUFFIX}`;
    return { mode: "text", body };
  }
  if (options.length <= maxButtons) {
    return {
      mode: "buttons",
      body: question,
      buttons: options.map((o) => ({ id: encodeButtonId(questionId, o.id), title: shortenButtonTitle(o.label) })),
    };
  }
  const list = options.map((o, i) => `${i + 1}) ${o.label}`).join("\n");
  return { mode: "text", body: `${question}\n${list}\n${NUMBER_PROMPT}` };
}

/** Validates a spec before it is stored: 0–10 options with unique, non-empty ids. */
export function validateSpec(spec: QuestionSpec): void {
  if (!spec.question.trim()) throw new Error("Question text is empty");
  if (spec.options.length > MAX_OPTIONS) throw new Error(`At most ${MAX_OPTIONS} options`);
  const ids = spec.options.map((o) => o.id);
  if (ids.some((id) => !id || id.includes(":"))) throw new Error("Option ids must be non-empty and contain no ':'");
  if (new Set(ids).size !== ids.length) throw new Error("Option ids must be unique");
}

/** Is a question past its expiry? */
export function isExpired(question: Pick<Question, "expiresAt">, now: Date): boolean {
  return new Date(question.expiresAt).getTime() <= now.getTime();
}

// ---------- list memory ----------

/** The id at 1-based position `n` of the remembered list, if it is of `type` and under 24h old. */
export function pickListItem(lastList: LastList | null | undefined, type: string, n: number, now: Date): string | null {
  if (!lastList || lastList.type !== type) return null;
  const shownAt = new Date(lastList.shownAt).getTime();
  if (Number.isNaN(shownAt) || now.getTime() - shownAt > LIST_MEMORY_MS) return null;
  if (!Number.isInteger(n) || n < 1 || n > lastList.ids.length) return null;
  return lastList.ids[n - 1];
}
