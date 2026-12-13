import { z } from "zod";

export const INTENTS = ["save_note", "question", "reminder", "smalltalk"] as const;
export type Intent = (typeof INTENTS)[number];

export const intentSchema = z.object({
  intent: z.enum(INTENTS),
  confidence: z.number().min(0).max(1).describe("How sure you are, from 0 to 1"),
  alternative: z.enum(INTENTS).describe("The second most likely intent (never the same as intent)"),
});
export type IntentResult = z.output<typeof intentSchema>;

/**
 * Below this, anything but save_note falls back to save_note: losing something
 * the user wanted kept is worse than saving a stray "ok".
 */
export const MIN_CONFIDENCE = 0.6;

/** Long pastes are always notes: never ask about them. */
export const MAX_ASK_INTENT_CHARS = 300;

/** Low confidence on a short message: save it as a note, then ask what the user meant. */
export function shouldAskIntent(result: Pick<IntentResult, "confidence">, text: string): boolean {
  return result.confidence < MIN_CONFIDENCE && text.trim().length < MAX_ASK_INTENT_CHARS;
}

/**
 * The intent fields' rules, asked in the same call as the understanding
 * (analyzeText, analyzeVoiceNote): one model call per message.
 */
export const INTENT_RULES = [
  'intent: what the user wants Nexus to do with this message. save_note: information to remember — a fact, idea, to-do, plan, quote, address, booking or receipt details, anything worth keeping; when in doubt, choose save_note. question: the user asks to find or recall something they saved (e.g. "what was the name of that cafe?", "show my notes about Rust"). reminder: the user asks to be reminded or to schedule something at a time (e.g. "remind me to call mom at 6pm"). smalltalk: greetings, thanks, reactions or chit-chat with nothing to save (e.g. "hi", "thanks!", "ok 👍").',
  "confidence: how sure you are of intent, from 0 to 1. alternative: the second most likely intent, different from intent.",
  "Whatever the intent, fill every other field as if the message were saved as a note.",
] as const;

/** The intent of a shortcut (no model call): certain, with save_note as the alternative. */
export function shortcutResult(intent: Intent): IntentResult {
  return { intent, confidence: 1, alternative: "save_note" };
}

export function resolveIntent(result: Pick<IntentResult, "intent" | "confidence">): Intent {
  if (result.intent !== "save_note" && result.confidence < MIN_CONFIDENCE) return "save_note";
  return result.intent;
}

// ---------- shortcuts: obvious messages need no model call ----------

/** Whole-message pleasantries: every word must be one of these (after normalising). */
const SMALLTALK_WORDS = new Set([
  "hi", "hii", "hiii", "hey", "heyy", "hello", "helo", "hola", "namaste", "yo",
  "thanks", "thank", "thx", "ty", "tysm", "shukriya", "dhanyavad", "dhanyavaad",
  "ok", "okay", "okk", "k", "kk", "cool", "great", "nice", "gm", "gn",
  "you", "a", "lot", "so", "much", "good", "morning", "night", "nexus",
]);
/** Words that make a message smalltalk on their own; the rest above only pad them ("thank you so much"). */
const SMALLTALK_CORE = new Set([
  "hi", "hii", "hiii", "hey", "heyy", "hello", "helo", "hola", "namaste", "yo",
  "thanks", "thank", "thx", "ty", "tysm", "shukriya", "dhanyavad", "dhanyavaad",
  "ok", "okay", "okk", "k", "kk", "cool", "great", "nice", "gm", "gn", "morning", "night",
]);
/** Reactions sent alone (any number of them, with or without skin tones). */
const EMOJI_CLASS = String.raw`[\u{1F44D}\u{1F44C}\u{1F64F}\u{1F642}\u{1F60A}\u{1F600}\u{1F604}\u{1F44B}\u{2764}\u{1F525}\u{2705}\u{1F3FB}-\u{1F3FF}\u{FE0F}]`; // 👍 👌 🙏 🙂 😊 😀 😄 👋 ❤ 🔥 ✅, skin tones, VS16
const SMALLTALK_EMOJI = new RegExp(`^(?:${EMOJI_CLASS}|\\s)+$`, "u");
const SMALLTALK_EMOJI_CHARS = new RegExp(EMOJI_CLASS, "gu");
/** Longer than this is never a bare greeting. */
const MAX_SMALLTALK_CHARS = 40;
const REMINDER_PREFIX = /^(?:remind me|yaad dilana)\b/i;

/**
 * The intent of an obvious message, or null (ask the classifier). Greetings,
 * thanks and reactions → smalltalk; "remind me …" / "yaad dilana …" → reminder.
 */
export function shortcutIntent(text: string): Intent | null {
  const t = text.trim();
  if (!t) return null;
  if (REMINDER_PREFIX.test(t)) return "reminder";
  if (t.length > MAX_SMALLTALK_CHARS) return null;
  if (SMALLTALK_EMOJI.test(t)) return "smalltalk";

  const words = t
    .toLowerCase()
    .replace(SMALLTALK_EMOJI_CHARS, " ")
    .replace(/[.,!?~]+/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0 || !words.every((w) => SMALLTALK_WORDS.has(w))) return null;
  return words.some((w) => SMALLTALK_CORE.has(w)) ? "smalltalk" : null;
}
