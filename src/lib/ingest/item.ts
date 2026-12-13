import type { DateQuestion, Understanding } from "@/lib/ai/understand";
import type { SuggestedReminder } from "@/lib/db/schema";
import { clampChars } from "@/lib/ai/prompt";

/** Pure helpers: what to save for an ingested message, and the WhatsApp reply. */

export type IngestSourceType = "text" | "link" | "youtube" | "instagram" | "image" | "pdf" | "voice";
type ContentKind = Understanding["content_kind"];
type Priority = Understanding["priority"];

/** Something to save, before understanding. LinkExtraction satisfies this. */
export type IngestSource = {
  sourceType: IngestSourceType;
  sourceUrl: string | null;
  title: string | null;
  content: string;
  notice: string | null;
  hint: string | null;
};

export type ItemDraft = {
  sourceType: IngestSourceType;
  sourceUrl: string | null;
  title: string;
  summary: string | null;
  contentText: string | null;
  topic: string | null;
  contentKind: ContentKind;
  priority: Priority;
  entities: Understanding["entities"];
  actionItems: string[];
  /** Clear future dates (≤3), each with its own title. */
  suggestedReminders: SuggestedReminder[];
  /** Not stored: ambiguous dates, asked one at a time as date_pick questions after saving. */
  dateQuestions: DateQuestion[];
  /** Shown in the reply, not stored. */
  notice: string | null;
};

export function noteSource(text: string): IngestSource {
  return { sourceType: "text", sourceUrl: null, title: null, content: text.trim(), notice: null, hint: null };
}

export const SOURCE_LABELS: Record<IngestSourceType, string> = {
  text: "WhatsApp note written by the user",
  link: "web page",
  youtube: "YouTube video",
  instagram: "Instagram link",
  image: "image sent on WhatsApp",
  pdf: "PDF document sent on WhatsApp",
  voice: "WhatsApp voice note from the user (transcript)",
};

/** An image: its text (OCR) and description become the stored content. */
export function imageSource(reading: { ocr_text: string; description: string }): IngestSource {
  const parts = [reading.ocr_text && `Text in image:\n${reading.ocr_text}`, `Description: ${reading.description}`];
  return { sourceType: "image", sourceUrl: null, title: null, content: parts.filter(Boolean).join("\n\n"), notice: null, hint: null };
}

/** A PDF: its key text, with the filename on top. */
export function pdfSource(filename: string | null, keyText: string, fallbackTitle: string | null): IngestSource {
  const parts = [filename && `File: ${filename}`, keyText];
  return { sourceType: "pdf", sourceUrl: null, title: fallbackTitle, content: parts.filter(Boolean).join("\n\n"), notice: null, hint: null };
}

/** A voice note: its transcript (plus translation, if any). */
export function voiceSource(content: string): IngestSource {
  return { sourceType: "voice", sourceUrl: null, title: null, content: content.trim(), notice: null, hint: null };
}

/** The model has something to work with: page/video text or the user's own note. */
export function hasUnderstandableContent(source: IngestSource, note: string): boolean {
  return source.content.trim().length > 0 || note.trim().length > 0;
}

function fallbackTitle(source: IngestSource): string {
  if (source.title) return source.title;
  switch (source.sourceType) {
    case "instagram":
      return "Instagram post";
    case "youtube":
      return "YouTube video";
    case "link":
      try {
        return new URL(source.sourceUrl ?? "").hostname.replace(/^www\./, "");
      } catch {
        return "Saved link";
      }
    case "image":
      return "Image";
    case "pdf":
      return "PDF document";
    case "text":
    case "voice":
      return clampChars(source.content.split("\n")[0] ?? "Note", 80) || "Note";
  }
}

const DEFAULT_KIND: Record<IngestSourceType, ContentKind> = {
  text: "note",
  link: "article",
  youtube: "video",
  instagram: "other",
  image: "other",
  pdf: "other",
  voice: "note",
};

export function buildItemDraft(source: IngestSource, note: string, understanding: Understanding | null): ItemDraft {
  const userNote = note.trim();
  const contentText = [userNote && `Note: ${userNote}`, source.content.trim()].filter(Boolean).join("\n\n") || null;
  const u = understanding;
  return {
    sourceType: source.sourceType,
    sourceUrl: source.sourceUrl,
    title: u?.title ?? clampChars(fallbackTitle(source), 80),
    summary: u?.summary ?? null,
    contentText,
    topic: u?.topic ?? null,
    contentKind: u?.content_kind ?? DEFAULT_KIND[source.sourceType],
    priority: u?.priority ?? "medium",
    entities: u?.entities ?? [],
    actionItems: u?.action_items ?? [],
    suggestedReminders: u?.suggested_reminders ?? [],
    dateQuestions: u?.date_questions ?? [],
    notice: source.notice,
  };
}

/** The first words of the saved reply, by source ("🖼 Saved: *…*"). */
export const SAVED_LEAD = {
  text: "✅ Saved",
  image: "🖼 Saved",
  pdf: "📄 Saved",
  updated: "✏️ Updated",
} as const;

export function savedLeadFor(sourceType: IngestSourceType): string {
  return sourceType === "image" ? SAVED_LEAD.image : sourceType === "pdf" ? SAVED_LEAD.pdf : SAVED_LEAD.text;
}

/** WhatsApp bold is *…*: keep the title on one line and free of asterisks. */
function whatsappBoldSafe(text: string): string {
  return text.replace(/[*\r\n]+/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * "✅ Saved: *<title>*\n<summary>\n🏷 <topic> · <priority>"
 * + the notice line if part of the link couldn't be read.
 * A found date is not mentioned here: it is asked as a separate question (offer_reminder).
 */
export function formatSavedReply(
  draft: Pick<ItemDraft, "title" | "summary" | "topic" | "priority" | "notice">,
  lead: string = SAVED_LEAD.text,
): string {
  const lines = [`${lead}: *${whatsappBoldSafe(draft.title) || "Untitled"}*`];
  if (draft.summary) lines.push(draft.summary);
  lines.push(`🏷 ${[draft.topic, draft.priority].filter(Boolean).join(" · ")}`);
  if (draft.notice) lines.push(draft.notice);
  return lines.join("\n");
}

// ---------- intent placeholder replies ----------

export const QUESTION_REPLY = "Search arrives in Phase 6.";
export const REMINDER_REPLY = "Reminders from text arrive in Phase 7.";
export const SMALLTALK_REPLY = "Hi! 👋 Send me anything you want to remember — notes, ideas or links.\nSend 'help' for commands.";
export const EMPTY_TEXT_REPLY = "Send me something to remember, or 'help' for commands.";
export const EMPTY_VOICE_REPLY = "I couldn't hear any words in that voice note.";
/** The daily AI limit is used up: the message was saved without AI fields. */
export const AI_LIMIT_REPLY = "AI limit reached for today — saved it raw, I'll summarise it later.";

export type NonNoteIntent = "question" | "reminder" | "smalltalk";

/**
 * The handler for a non-note intent, run on the user's original text. Used by
 * normal routing and by the intent_unclear answer. Placeholders until Phases 6/7.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- the text is used once Phases 6/7 replace the placeholders
export function handleIntent(intent: NonNoteIntent, _text: string): { reply: string } {
  switch (intent) {
    case "question":
      return { reply: QUESTION_REPLY };
    case "reminder":
      return { reply: REMINDER_REPLY };
    case "smalltalk":
      return { reply: SMALLTALK_REPLY };
  }
}
