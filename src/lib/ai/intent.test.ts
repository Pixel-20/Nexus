import { describe, expect, it, vi } from "vitest";

const { generateJson } = vi.hoisted(() => ({ generateJson: vi.fn() }));
vi.mock("@/lib/env", () => ({ env: { MODEL_FAST: "fast" } }));
vi.mock("./gemini", () => ({ generateJson }));

import {
  classifyIntent,
  intentSchema,
  MAX_ASK_INTENT_CHARS,
  MIN_CONFIDENCE,
  resolveIntent,
  shortcutIntent,
  shouldAskIntent,
} from "./intent";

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

describe("shortcutIntent", () => {
  it("greetings, thanks and acknowledgements are smalltalk", () => {
    for (const text of ["hi", "Hello!", "hey nexus", "thanks", "Thank you so much!", "ok", "OK.", "okay 👍", "k", "thx", "shukriya", "good morning", "ok thanks"]) {
      expect(shortcutIntent(text), text).toBe("smalltalk");
    }
  });

  it("reactions sent alone are smalltalk", () => {
    for (const text of ["👍", "👍👍", "🙏", "👍🏽", "❤️", " 👌 "]) {
      expect(shortcutIntent(text), text).toBe("smalltalk");
    }
  });

  it("'remind me' / 'yaad dilana' at the start is a reminder", () => {
    expect(shortcutIntent("remind me to call mom at 6pm")).toBe("reminder");
    expect(shortcutIntent("Remind me tomorrow about the rent")).toBe("reminder");
    expect(shortcutIntent("yaad dilana kal dentist")).toBe("reminder");
    expect(shortcutIntent("Yaad dilana: passport renewal")).toBe("reminder");
  });

  it("everything else goes to the classifier", () => {
    for (const text of [
      "",
      "   ",
      "hi, my wifi password is hunter2",
      "thanks to Riya for the book: The Pragmatic Programmer",
      "ok so the meeting moved to 5",
      "good",
      "you",
      "what did I save about Rust?",
      "can you remind me what the cafe was called?",
      "reminders app idea",
      "remind memo",
      "dentist thursday",
      "👍 the plan is to ship on Friday",
      "🎉",
    ]) {
      expect(shortcutIntent(text), JSON.stringify(text)).toBeNull();
    }
  });
});

describe("classifyIntent", () => {
  it("answers obvious messages without a model call", async () => {
    await expect(classifyIntent("thanks!")).resolves.toEqual({
      intent: "smalltalk",
      raw: { intent: "smalltalk", confidence: 1, alternative: "save_note" },
    });
    await expect(classifyIntent("remind me to pay rent on the 5th")).resolves.toMatchObject({ intent: "reminder" });
    expect(generateJson).not.toHaveBeenCalled();
  });

  it("calls the classifier for the rest", async () => {
    generateJson.mockResolvedValueOnce({ intent: "save_note", confidence: 0.9, alternative: "question" });
    await expect(classifyIntent("dentist thursday 5pm")).resolves.toMatchObject({ intent: "save_note" });
    expect(generateJson).toHaveBeenCalledTimes(1);
  });
});
