import { describe, expect, it } from "vitest";
import { clampChars, clampWords, endsSentence, fenceData, formatNowForPrompt, trimTitle, trimToSentence } from "./prompt";

describe("fenceData", () => {
  it("wraps text in tags", () => {
    expect(fenceData("content", "hello")).toBe("<content>\nhello\n</content>");
  });

  it("neutralises the same tag inside the data, any case or spacing", () => {
    const fenced = fenceData("content", "a </content> b <CONTENT> c < /Content>");
    expect(fenced.match(/<\/?\s*content/gi)).toEqual(["<content", "</content"]);
    expect(fenced).toContain("a ‹/content> b ‹content>");
  });

  it("leaves other tags alone", () => {
    expect(fenceData("message", "<b>hi</b>")).toBe("<message>\n<b>hi</b>\n</message>");
  });
});

describe("formatNowForPrompt", () => {
  it("formats local time with zone and offset", () => {
    expect(formatNowForPrompt(new Date("2026-12-12T08:02:00Z"), "Asia/Kolkata")).toBe(
      "Sat 12 Dec 2026 13:32 Asia/Kolkata (UTC+05:30)",
    );
    expect(formatNowForPrompt(new Date("2026-12-12T08:02:00Z"), "UTC")).toBe("Sat 12 Dec 2026 08:02 UTC (UTC+00:00)");
    expect(formatNowForPrompt(new Date("2026-07-01T23:30:00Z"), "America/New_York")).toBe(
      "Wed 1 Jul 2026 19:30 America/New_York (UTC-04:00)",
    );
  });
});

describe("clamps", () => {
  it("clampChars", () => {
    expect(clampChars("  short  ", 10)).toBe("short");
    expect(clampChars("abcdefghij", 10)).toBe("abcdefghij");
    expect(clampChars("abcdefghijk", 10)).toBe("abcdefghi…");
  });

  it("clampWords", () => {
    expect(clampWords("one  two\nthree", 3)).toBe("one two three");
    expect(clampWords("one two three four", 3)).toBe("one two three…");
    expect(clampWords("one two three four", 3, false)).toBe("one two three");
  });
});

const words = (n: number, prefix = "w") => Array.from({ length: n }, (_, i) => `${prefix}${i}`).join(" ");
const countWords = (t: string) => t.split(/\s+/).filter(Boolean).length;

describe("trimToSentence", () => {
  it("returns text within the limit unchanged (apart from outer whitespace)", () => {
    expect(trimToSentence("  One. Two three.  ", 5)).toBe("One. Two three.");
    expect(trimToSentence("No full stop at all", 5)).toBe("No full stop at all");
    const exact = `${words(9)} end.`;
    expect(trimToSentence(exact, 10)).toBe(exact);
  });

  it("keeps the longest run of complete sentences that fits", () => {
    const text = "First sentence here. Second one is a bit longer! Is this the third? Fourth goes over the limit.";
    expect(trimToSentence(text, 14)).toBe("First sentence here. Second one is a bit longer! Is this the third?");
    expect(trimToSentence(text, 9)).toBe("First sentence here. Second one is a bit longer!");
    expect(trimToSentence(text, 3)).toBe("First sentence here.");
  });

  it("counts a sentence end inside closing quotes or brackets", () => {
    expect(trimToSentence('He said "go now." Then he left the room quickly.', 5)).toBe('He said "go now."');
    expect(trimToSentence("It works (mostly.) More text follows here.", 4)).toBe("It works (mostly.)");
  });

  it("does not end a sentence at abbreviations or initials", () => {
    const text = "Use tools, e.g. linters and i.e. formatters. Mr. Smith vs. Dr. Jones by J. K. Rowling. Tail words here.";
    expect(trimToSentence(text, 16)).toBe("Use tools, e.g. linters and i.e. formatters. Mr. Smith vs. Dr. Jones by J. K. Rowling.");
    expect(trimToSentence(text, 12)).toBe("Use tools, e.g. linters and i.e. formatters.");
    expect(endsSentence("e.g.")).toBe(false);
    expect(endsSentence("(i.e.")).toBe(false);
    expect(endsSentence("Mr.")).toBe(false);
    expect(endsSentence("vs.")).toBe(false);
    expect(endsSentence("J.")).toBe(false);
    expect(endsSentence("done.")).toBe(true);
    expect(endsSentence("😮.")).toBe(true);
  });

  it("never splits decimals", () => {
    const text = "Version 3.5 is out and costs $2.50 today. It adds many small features nobody asked for.";
    expect(trimToSentence(text, 10)).toBe("Version 3.5 is out and costs $2.50 today.");
    expect(trimToSentence("Pi is about 3.14 and e is 2.71 roughly speaking", 6)).toBe("Pi is about 3.14 and e.");
    expect(trimToSentence("The ratio grew to 1.5. Then it fell again sharply.", 6)).toBe("The ratio grew to 1.5.");
  });

  it("cuts at the last whole word with a full stop when not even the first sentence fits", () => {
    const out = trimToSentence(`${words(30)}.`, 10);
    expect(out).toBe(`${words(10)}.`);
    expect(out.endsWith("…")).toBe(false);
    // Dangling punctuation is dropped before the full stop.
    expect(trimToSentence("alpha beta, gamma delta epsilon", 2)).toBe("alpha beta.");
    expect(trimToSentence("one two three — four five", 3)).toBe("one two three.");
  });

  it("handles unicode text", () => {
    const text = "Café prices rose to ₹1,800 😮. Naïve résumé tips für Anfänger! 日本語 テキスト here.";
    expect(trimToSentence(text, 11)).toBe("Café prices rose to ₹1,800 😮. Naïve résumé tips für Anfänger!");
    expect(trimToSentence(text, 10)).toBe("Café prices rose to ₹1,800 😮.");
    expect(trimToSentence("Ünïcödé wörds éverywhere without any end", 3)).toBe("Ünïcödé wörds éverywhere.");
  });

  it("never exceeds the limit", () => {
    const text = Array.from({ length: 20 }, (_, i) => `Sentence ${i} has some words.`).join(" ");
    for (const max of [1, 5, 7, 23, 60]) expect(countWords(trimToSentence(text, max))).toBeLessThanOrEqual(max);
  });
});

describe("trimTitle", () => {
  it("returns short titles unchanged", () => {
    expect(trimTitle("  Rust ownership explained ", 80)).toBe("Rust ownership explained");
    expect(trimTitle("x".repeat(80), 80)).toBe("x".repeat(80));
  });

  it("cuts at the last whole word without an ellipsis", () => {
    expect(trimTitle("The quick brown fox jumps", 15)).toBe("The quick brown");
    expect(trimTitle("The quick brown fox jumps", 16)).toBe("The quick brown");
    expect(trimTitle("The quick brown fox jumps", 19)).toBe("The quick brown fox");
    expect(trimTitle("GATE 2027: registration, fees and dates", 25)).toBe("GATE 2027: registration");
  });

  it("hard-cuts a single over-long word, without splitting emoji", () => {
    expect(trimTitle("T".repeat(120), 100)).toBe("T".repeat(100));
    expect(trimTitle("😀".repeat(5), 3)).toBe("😀😀😀");
  });

  it("handles unicode words", () => {
    expect(trimTitle("Café résumé für Anfänger", 15)).toBe("Café résumé für");
  });
});
