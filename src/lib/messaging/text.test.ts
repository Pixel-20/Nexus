import { describe, expect, it } from "vitest";
import { MAX_MESSAGE_LENGTH, formatWithPendingNotes, splitMessage } from "./text";

describe("splitMessage", () => {
  it("returns short messages unchanged (trimmed)", () => {
    expect(splitMessage("hello")).toEqual(["hello"]);
    expect(splitMessage("  hi  ")).toEqual(["hi"]);
    expect(splitMessage("x".repeat(MAX_MESSAGE_LENGTH))).toHaveLength(1);
  });

  it("returns nothing for empty or whitespace-only input", () => {
    expect(splitMessage("")).toEqual([]);
    expect(splitMessage(" \n\n ")).toEqual([]);
  });

  it("splits long text into chunks of at most 4000 characters", () => {
    const text = "word ".repeat(3000); // 15000 chars
    const chunks = splitMessage(text);
    expect(chunks.length).toBeGreaterThan(3);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(MAX_MESSAGE_LENGTH);
    expect(chunks.join(" ")).toBe(text.trim());
  });

  it("prefers paragraph breaks, then line breaks, then spaces", () => {
    const a = "a".repeat(30);
    const b = "b".repeat(30);
    expect(splitMessage(`${a} x\n${a}\n\n${b}`, 70)).toEqual([`${a} x\n${a}`, b]);
    expect(splitMessage(`${a} x\n${b}`, 40)).toEqual([`${a} x`, b]);
    expect(splitMessage(`${a} ${b}`, 40)).toEqual([a, b]);
  });

  it("hard-cuts when there is no usable boundary", () => {
    const text = "x".repeat(25);
    expect(splitMessage(text, 10)).toEqual(["x".repeat(10), "x".repeat(10), "x".repeat(5)]);
  });

  it("ignores boundaries in the first half (avoids tiny chunks)", () => {
    const text = `ab ${"x".repeat(30)}`;
    expect(splitMessage(text, 20)[0]).toHaveLength(20);
  });

  it("never splits a surrogate pair", () => {
    const text = "😀".repeat(10); // 20 code units
    const chunks = splitMessage(text, 7);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(7);
      expect(c).toMatch(/^(😀)+$/u);
    }
    expect(chunks.join("")).toBe(text);
  });

  it("does not lose content", () => {
    const text = Array.from({ length: 400 }, (_, i) => `Line ${i}: ${"lorem ipsum ".repeat(i % 7)}`).join("\n");
    const chunks = splitMessage(text, 500);
    expect(chunks.join("\n").replace(/\s+/g, " ")).toBe(text.replace(/\s+/g, " ").trim());
  });

  it("rejects a nonsensical max", () => {
    expect(() => splitMessage("abc", 1)).toThrow();
    expect(() => splitMessage("abc", 2.5)).toThrow();
  });
});

describe("formatWithPendingNotes", () => {
  it("returns the text unchanged with no notes", () => {
    expect(formatWithPendingNotes("hi", [])).toBe("hi");
  });

  it("appends notes under a — line", () => {
    expect(formatWithPendingNotes("hi", ["note 1", "note 2"])).toBe("hi\n\n—\nnote 1\n\nnote 2");
  });
});
