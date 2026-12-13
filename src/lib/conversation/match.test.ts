import { describe, expect, it } from "vitest";
import {
  compactButtonId,
  decodeButtonId,
  encodeButtonId,
  FREE_TEXT_SUFFIX,
  isExpired,
  isShortAnswerText,
  matchAnswer,
  NUMBER_PROMPT,
  pickListItem,
  QUESTION_KINDS,
  renderQuestion,
  SAFE_DEFAULT_DESCRIPTIONS,
  shortenButtonTitle,
  validateSpec,
} from "./match";

const Q_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_Q_ID = "22222222-2222-4222-8222-222222222222";

const yesNo = {
  id: Q_ID,
  options: [
    { id: "yes", label: "Add reminder" },
    { id: "no", label: "No thanks" },
  ],
};
const intentQ = {
  id: Q_ID,
  options: [
    { id: "keep", label: "Keep note" },
    { id: "search", label: "Search memory" },
    { id: "reminder", label: "Set reminder" },
  ],
};
const freeText = { id: Q_ID, options: [] };

describe("button ids", () => {
  it("round-trips <questionId>:<optionId>", () => {
    const id = encodeButtonId(Q_ID, "yes");
    expect(id).toBe(`${Q_ID}:yes`);
    expect(id.length).toBeLessThanOrEqual(256);
    expect(decodeButtonId(id)).toEqual({ questionId: Q_ID, optionId: "yes" });
  });

  it("compacts to '<32 hex>:<optionId>' (≤ 64 bytes) and decodes both forms to the same question", () => {
    const compact = compactButtonId(encodeButtonId(Q_ID, "yes"));
    expect(compact).toBe(`${Q_ID.replace(/-/g, "")}:yes`);
    expect(Buffer.byteLength(compact)).toBeLessThanOrEqual(64);
    expect(decodeButtonId(compact)).toEqual({ questionId: Q_ID, optionId: "yes" });
    expect(decodeButtonId(compact.toUpperCase().replace(":YES", ":yes"))).toEqual({ questionId: Q_ID, optionId: "yes" });
    expect(matchAnswer(yesNo, { tap: { data: compact } })).toEqual({ type: "option", optionId: "yes", method: "button" });
    // Ids that aren't "<uuid>:…" are left as they are.
    expect(compactButtonId("q:yes")).toBe("q:yes");
  });

  it("rejects malformed ids", () => {
    for (const id of [null, undefined, "", "yes", ":yes", `${Q_ID}:`]) expect(decodeButtonId(id)).toBeNull();
  });

  it("accepts a tap only for THIS question and one of its options", () => {
    expect(matchAnswer(yesNo, { tap: { data: encodeButtonId(Q_ID, "no") } })).toEqual({
      type: "option",
      optionId: "no",
      method: "button",
    });
    // Another question (e.g. another user's, or an older one of this user's).
    expect(matchAnswer(yesNo, { tap: { data: encodeButtonId(OTHER_Q_ID, "yes") } })).toEqual({ type: "wrong_question" });
    // Right question, option it doesn't have.
    expect(matchAnswer(yesNo, { tap: { data: encodeButtonId(Q_ID, "search") } })).toEqual({ type: "wrong_question" });
    expect(matchAnswer(yesNo, { tap: { data: "garbage" } })).toEqual({ type: "wrong_question" });
  });
});

describe("matchAnswer (text)", () => {
  it("maps a bare number 1..n to that option", () => {
    expect(matchAnswer(intentQ, { text: "2" })).toEqual({ type: "option", optionId: "search", method: "number" });
    expect(matchAnswer(intentQ, { text: " 3. " })).toEqual({ type: "option", optionId: "reminder", method: "number" });
  });

  it("flags numbers outside 1..n", () => {
    expect(matchAnswer(intentQ, { text: "4" })).toEqual({ type: "invalid_number", max: 3 });
    expect(matchAnswer(intentQ, { text: "0" })).toEqual({ type: "invalid_number", max: 3 });
  });

  it("treats a number as text for a free-text question (no model call)", () => {
    expect(matchAnswer(freeText, { text: "5" })).toEqual({ type: "text" });
  });

  it("yes/no to a free-text question keeps the safe default (no model call)", () => {
    for (const t of ["yes", "no", "ok", "nahi"]) expect(matchAnswer(freeText, { text: t })).toEqual({ type: "skip" });
  });

  it("matches an option label case-insensitively after trimming", () => {
    expect(matchAnswer(intentQ, { text: "  search MEMORY " })).toEqual({
      type: "option",
      optionId: "search",
      method: "label",
    });
    expect(matchAnswer(yesNo, { text: "no thanks" })).toEqual({ type: "option", optionId: "no", method: "label" });
  });

  it("understands yes/no, including Hinglish and emoji, for yes/no questions", () => {
    for (const t of ["yes", "Y", "ok", "Okay!", "sure", "haan", "ha", "han", "👍", "👍🏽"]) {
      expect(matchAnswer(yesNo, { text: t })).toEqual({ type: "option", optionId: "yes", method: "yesno" });
    }
    for (const t of ["no", "N", "nope", "nahi", "nah", "👎"]) {
      expect(matchAnswer(yesNo, { text: t })).toEqual({ type: "option", optionId: "no", method: "yesno" });
    }
  });

  it("does not read yes as an option on other questions: it asks for the number (no model call)", () => {
    expect(matchAnswer(intentQ, { text: "yes" })).toEqual({ type: "pick_number", max: 3 });
    expect(matchAnswer(intentQ, { text: "ok 👍" })).toEqual({ type: "unknown" });
  });

  it("no on other questions declines: the safe default (no model call)", () => {
    for (const t of ["no", "nope", "nahi"]) expect(matchAnswer(intentQ, { text: t })).toEqual({ type: "skip" });
  });

  it("recognises skip words on any question", () => {
    for (const t of ["skip", "Cancel", "nevermind", "never mind", "chhodo", "skip."]) {
      expect(matchAnswer(yesNo, { text: t })).toEqual({ type: "skip" });
      expect(matchAnswer(freeText, { text: t })).toEqual({ type: "skip" });
    }
  });

  it("returns unknown for anything else", () => {
    expect(matchAnswer(yesNo, { text: "what about tomorrow instead" })).toEqual({ type: "unknown" });
    expect(matchAnswer(yesNo, { text: "" })).toEqual({ type: "unknown" });
    expect(matchAnswer(freeText, { text: "it's the cafe from the trip" })).toEqual({ type: "unknown" });
  });
});

describe("isShortAnswerText", () => {
  it("is true only for a bare number, yes/no or skip", () => {
    for (const t of ["1", " 2 ", "yes", "nahi", "👍", "skip", "never mind"]) expect(isShortAnswerText(t)).toBe(true);
    for (const t of [null, "", "help", "connect calendar", "remind", "1 more thing", "yes please add"]) {
      expect(isShortAnswerText(t)).toBe(false);
    }
  });
});

describe("shortenButtonTitle", () => {
  it("keeps titles of 20 chars or less", () => {
    expect(shortenButtonTitle("Wed 25 Dec, 10:30 PM")).toBe("Wed 25 Dec, 10:30 PM");
  });

  it("cuts longer titles at a word boundary", () => {
    const t = shortenButtonTitle("Search my whole memory now");
    expect(t).toBe("Search my whole");
    expect(Array.from(t).length).toBeLessThanOrEqual(20);
  });

  it("hard-cuts a single long word", () => {
    expect(shortenButtonTitle("Supercalifragilisticexpialidocious")).toBe("Supercalifragilistic");
  });
});

describe("renderQuestion", () => {
  it("uses reply buttons for up to 3 options, with encoded ids", () => {
    const r = renderQuestion(Q_ID, "Add it?", yesNo.options);
    expect(r).toEqual({
      mode: "buttons",
      body: "Add it?",
      buttons: [
        { id: `${Q_ID}:yes`, title: "Add reminder" },
        { id: `${Q_ID}:no`, title: "No thanks" },
      ],
    });
  });

  it("uses a numbered text list for more than 3 options", () => {
    const options = ["A", "B", "C", "D"].map((l, i) => ({ id: `o${i}`, label: l }));
    expect(renderQuestion(Q_ID, "Which one?", options)).toEqual({
      mode: "text",
      body: `Which one?\n1) A\n2) B\n3) C\n4) D\n${NUMBER_PROMPT}`,
    });
  });

  it("ends a free-text question with the skip hint", () => {
    expect(renderQuestion(Q_ID, "What should I remember about this link?", [])).toEqual({
      mode: "text",
      body: `What should I remember about this link? ${FREE_TEXT_SUFFIX}`,
    });
  });
});

describe("validateSpec", () => {
  const base = { kind: "link_note" as const, question: "Q?", context: {} };
  it("accepts 0 to 10 unique options", () => {
    expect(() => validateSpec({ ...base, options: [] })).not.toThrow();
    const ten = Array.from({ length: 10 }, (_, i) => ({ id: `o${i}`, label: `${i}` }));
    expect(() => validateSpec({ ...base, options: ten })).not.toThrow();
  });

  it("rejects too many, duplicate or ':'-containing ids", () => {
    const eleven = Array.from({ length: 11 }, (_, i) => ({ id: `o${i}`, label: `${i}` }));
    expect(() => validateSpec({ ...base, options: eleven })).toThrow();
    expect(() => validateSpec({ ...base, options: [{ id: "a", label: "1" }, { id: "a", label: "2" }] })).toThrow();
    expect(() => validateSpec({ ...base, options: [{ id: "a:b", label: "1" }] })).toThrow();
    expect(() => validateSpec({ ...base, question: " ", options: [] })).toThrow();
  });
});

describe("safe defaults", () => {
  it("every kind has one, and none of them loses data", () => {
    expect(Object.keys(SAFE_DEFAULT_DESCRIPTIONS).sort()).toEqual([...QUESTION_KINDS].sort());
    expect(SAFE_DEFAULT_DESCRIPTIONS).toEqual({
      intent_unclear: "keep the note",
      offer_reminder: "no reminder; the date stays on the item",
      date_pick: "no date (after a day was picked: that day, all-day)",
      link_note: "keep the link as is",
      voice_check: "keep the transcript",
    });
  });
});

describe("isExpired", () => {
  it("is true at or after expires_at", () => {
    const now = new Date("2026-12-13T10:00:00Z");
    expect(isExpired({ expiresAt: "2026-12-13T10:00:00Z" }, now)).toBe(true);
    expect(isExpired({ expiresAt: "2026-12-13T09:59:59Z" }, now)).toBe(true);
    expect(isExpired({ expiresAt: "2026-12-13T10:00:01Z" }, now)).toBe(false);
  });
});

describe("pickListItem", () => {
  const now = new Date("2026-12-13T10:00:00Z");
  const list = { type: "search", ids: ["a", "b", "c"], shownAt: "2026-12-13T09:00:00Z" };

  it("returns the id at 1-based position n", () => {
    expect(pickListItem(list, "search", 1, now)).toBe("a");
    expect(pickListItem(list, "search", 3, now)).toBe("c");
  });

  it("returns null for a different list type", () => {
    expect(pickListItem(list, "reminders", 1, now)).toBeNull();
  });

  it("returns null for a list older than 24h", () => {
    expect(pickListItem({ ...list, shownAt: "2026-12-12T09:59:59Z" }, "search", 1, now)).toBeNull();
    expect(pickListItem({ ...list, shownAt: "2026-12-12T10:00:00Z" }, "search", 1, now)).toBe("a");
  });

  it("returns null for out-of-range positions or no list", () => {
    expect(pickListItem(list, "search", 0, now)).toBeNull();
    expect(pickListItem(list, "search", 4, now)).toBeNull();
    expect(pickListItem(null, "search", 1, now)).toBeNull();
  });
});
