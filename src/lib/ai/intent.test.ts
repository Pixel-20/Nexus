import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/env", () => ({ env: {} }));

import { intentSchema, MAX_ASK_INTENT_CHARS, MIN_CONFIDENCE, resolveIntent, shouldAskIntent } from "./intent";

describe("resolveIntent", () => {
  it("keeps confident classifications", () => {
    expect(resolveIntent({ intent: "question", confidence: 0.9 })).toBe("question");
    expect(resolveIntent({ intent: "reminder", confidence: MIN_CONFIDENCE })).toBe("reminder");
    expect(resolveIntent({ intent: "smalltalk", confidence: 0.95 })).toBe("smalltalk");
  });

  it("falls back to save_note when unsure, so nothing is lost", () => {
    expect(resolveIntent({ intent: "smalltalk", confidence: 0.4 })).toBe("save_note");
    expect(resolveIntent({ intent: "question", confidence: 0.59 })).toBe("save_note");
    expect(resolveIntent({ intent: "save_note", confidence: 0.1 })).toBe("save_note");
  });
});

describe("intentSchema", () => {
  it("accepts only the four intents, a 0..1 confidence and an alternative", () => {
    expect(intentSchema.safeParse({ intent: "save_note", confidence: 0.8, alternative: "question" }).success).toBe(true);
    expect(intentSchema.safeParse({ intent: "save_note", confidence: 0.8 }).success).toBe(false);
    expect(intentSchema.safeParse({ intent: "search", confidence: 0.8, alternative: "question" }).success).toBe(false);
    expect(intentSchema.safeParse({ intent: "question", confidence: 1.5, alternative: "save_note" }).success).toBe(false);
    expect(intentSchema.safeParse({ intent: "question", confidence: 0.5, alternative: "search" }).success).toBe(false);
  });
});

describe("shouldAskIntent", () => {
  it("asks only for short messages classified with low confidence", () => {
    expect(shouldAskIntent({ confidence: 0.4 }, "dentist thursday?")).toBe(true);
    expect(shouldAskIntent({ confidence: MIN_CONFIDENCE }, "dentist thursday?")).toBe(false);
    expect(shouldAskIntent({ confidence: 0.9 }, "hi")).toBe(false);
  });

  it("never asks about long pastes", () => {
    expect(shouldAskIntent({ confidence: 0.1 }, "x".repeat(MAX_ASK_INTENT_CHARS))).toBe(false);
    expect(shouldAskIntent({ confidence: 0.1 }, "x".repeat(MAX_ASK_INTENT_CHARS - 1))).toBe(true);
  });
});
