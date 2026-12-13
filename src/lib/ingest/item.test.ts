import { describe, expect, it } from "vitest";
import type { Understanding } from "@/lib/ai/understand";
import {
  buildItemDraft,
  formatSavedReply,
  hasUnderstandableContent,
  imageSource,
  type IngestSource,
  noteSource,
  pdfSource,
  SAVED_LEAD,
  savedLeadFor,
  voiceSource,
} from "./item";
import { INSTAGRAM_NOTICE } from "./link";


const understanding: Understanding = {
  title: "Rust ownership explained",
  summary: "A walkthrough of borrowing and lifetimes.",
  topic: "rust",
  content_kind: "article",
  priority: "low",
  entities: [{ name: "Rust", type: "tech" }],
  action_items: [],
  suggested_reminders: [],
  date_questions: [],
};

const webSource: IngestSource = {
  sourceType: "link",
  sourceUrl: "https://www.example.com/rust",
  title: "Rust ownership",
  content: "Title: Rust ownership\n\nBody text",
  notice: null,
  hint: null,
};

describe("formatSavedReply", () => {
  it("uses the specified format", () => {
    const draft = buildItemDraft(webSource, "", understanding);
    expect(formatSavedReply(draft)).toBe(
      "✅ Saved: *Rust ownership explained*\nA walkthrough of borrowing and lifetimes.\n🏷 rust · low",
    );
  });

  it("does not mention a found date: that is asked as a separate question", () => {
    const draft = buildItemDraft(webSource, "", {
      ...understanding,
      priority: "high",
      suggested_reminders: [{ title: "Deadline", startAt: "2026-12-19T12:30:00Z", allDay: false }],
    });
    expect(formatSavedReply(draft)).toBe(
      "✅ Saved: *Rust ownership explained*\nA walkthrough of borrowing and lifetimes.\n🏷 rust · high",
    );
  });

  it("keeps the bold title intact when it contains asterisks or newlines", () => {
    const draft = buildItemDraft(webSource, "", { ...understanding, title: "5 *amazing*\ntips" });
    expect(formatSavedReply(draft).split("\n")[0]).toBe("✅ Saved: *5 amazing tips*");
  });

  it("appends the notice and tolerates a missing summary/topic", () => {
    const instagram: IngestSource = {
      sourceType: "instagram",
      sourceUrl: "https://www.instagram.com/reel/abc/",
      title: null,
      content: "",
      notice: INSTAGRAM_NOTICE,
      hint: null,
    };
    expect(formatSavedReply(buildItemDraft(instagram, "", null))).toBe(
      `✅ Saved: *Instagram post*\n🏷 medium\n${INSTAGRAM_NOTICE}`,
    );
  });
});

describe("buildItemDraft", () => {
  it("maps understanding to item columns and keeps the user's note in content_text", () => {
    const draft = buildItemDraft(webSource, "read before Monday", {
      ...understanding,
      action_items: ["Read the borrowing chapter"],
      suggested_reminders: [{ title: "Read", startAt: "2026-12-14T09:00:00+05:30", allDay: false }],
    });
    expect(draft).toEqual({
      sourceType: "link",
      sourceUrl: "https://www.example.com/rust",
      title: "Rust ownership explained",
      summary: "A walkthrough of borrowing and lifetimes.",
      contentText: "Note: read before Monday\n\nTitle: Rust ownership\n\nBody text",
      topic: "rust",
      contentKind: "article",
      priority: "low",
      entities: [{ name: "Rust", type: "tech" }],
      actionItems: ["Read the borrowing chapter"],
      suggestedReminders: [{ title: "Read", startAt: "2026-12-14T09:00:00+05:30", allDay: false }],
      dateQuestions: [],
      notice: null,
    });
  });

  it("keeps clear dates and ambiguous ones side by side (each asked or offered separately)", () => {
    const dateQuestion = {
      title: "Exam",
      question: "Which 5th?",
      options: [
        { label: "5 Jan", startAt: "2027-01-05T00:00:00+05:30", allDay: true },
        { label: "5 Feb", startAt: "2027-02-05T00:00:00+05:30", allDay: true },
      ],
    };
    const read = { title: "Read", startAt: "2026-12-14T09:00:00+05:30", allDay: false };
    const draft = buildItemDraft(webSource, "", { ...understanding, suggested_reminders: [read], date_questions: [dateQuestion] });
    expect(draft.suggestedReminders).toEqual([read]);
    expect(draft.dateQuestions).toEqual([dateQuestion]);
  });

  it("falls back to sensible defaults without understanding", () => {
    const unreadable: IngestSource = { ...webSource, title: null, content: "", notice: "Couldn't open that page" };
    expect(buildItemDraft(unreadable, "", null)).toMatchObject({
      title: "example.com",
      summary: null,
      contentText: null,
      topic: null,
      contentKind: "article",
      priority: "medium",
      entities: [],
      actionItems: [],
      suggestedReminders: [],
      dateQuestions: [],
    });
    expect(buildItemDraft({ ...webSource, sourceType: "youtube", title: null }, "", null)).toMatchObject({
      title: "YouTube video",
      contentKind: "video",
    });
  });

  it("stores a text note as source_type text", () => {
    const draft = buildItemDraft(noteSource("  Wifi password at Ana's is tulip42  "), "", {
      ...understanding,
      content_kind: "note",
    });
    expect(draft).toMatchObject({ sourceType: "text", sourceUrl: null, contentText: "Wifi password at Ana's is tulip42" });
  });
});

describe("hasUnderstandableContent", () => {
  it("needs either content or a note", () => {
    const empty: IngestSource = { ...webSource, content: "" };
    expect(hasUnderstandableContent(empty, "")).toBe(false);
    expect(hasUnderstandableContent(empty, "  ")).toBe(false);
    expect(hasUnderstandableContent(empty, "my note")).toBe(true);
    expect(hasUnderstandableContent(webSource, "")).toBe(true);
  });
});

describe("media sources", () => {
  it("image: stores OCR text and the description, with the caption as the note", () => {
    const source = imageSource({ ocr_text: "TOTAL ₹2,400", description: "A photo of an electricity bill." });
    expect(source).toMatchObject({ sourceType: "image", sourceUrl: null });
    const draft = buildItemDraft(source, "pay this", null);
    expect(draft.contentText).toBe("Note: pay this\n\nText in image:\nTOTAL ₹2,400\n\nDescription: A photo of an electricity bill.");
    expect(draft.title).toBe("Image");
    expect(draft.sourceType).toBe("image");
  });

  it("image without text: description only", () => {
    expect(imageSource({ ocr_text: "", description: "A sunset." }).content).toBe("Description: A sunset.");
  });

  it("pdf: key text under the filename; filename title as fallback", () => {
    const source = pdfSource("Invoice_March.pdf", "Amount due: 500", "Invoice March");
    expect(source.content).toBe("File: Invoice_March.pdf\n\nAmount due: 500");
    expect(buildItemDraft(source, "", null).title).toBe("Invoice March");
    expect(buildItemDraft(pdfSource(null, "x", null), "", null).title).toBe("PDF document");
  });

  it("voice: the transcript is a note", () => {
    const draft = buildItemDraft(voiceSource(" buy milk "), "", null);
    expect(draft).toMatchObject({ sourceType: "voice", contentText: "buy milk", title: "buy milk", contentKind: "note" });
  });

  it("the saved reply starts with 🖼 for images and 📄 for PDFs", () => {
    const draft = { title: "Bill", summary: null, topic: "bills", priority: "high" as const, notice: null };
    expect(formatSavedReply(draft, savedLeadFor("image"))).toBe("🖼 Saved: *Bill*\n🏷 bills · high");
    expect(formatSavedReply(draft, savedLeadFor("pdf"))).toMatch(/^📄 Saved: \*Bill\*/u);
    expect(formatSavedReply(draft, savedLeadFor("voice"))).toMatch(/^✅ Saved/u);
    expect(formatSavedReply(draft)).toMatch(/^✅ Saved/u);
    expect(SAVED_LEAD.updated).toBe("✏️ Updated");
  });
});
