import { describe, expect, it } from "vitest";
import { REPLY_WINDOW_MS, isWithinReplyWindow } from "./window";

const NOW = new Date("2026-12-12T12:00:00Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const MIN = 60_000;
const HOUR = 60 * MIN;

describe("isWithinReplyWindow", () => {
  it("is 23h50m", () => {
    expect(REPLY_WINDOW_MS).toBe(23 * HOUR + 50 * MIN);
  });

  it("allows recent inbound messages", () => {
    expect(isWithinReplyWindow(ago(0), NOW)).toBe(true);
    expect(isWithinReplyWindow(ago(5 * MIN), NOW)).toBe(true);
    expect(isWithinReplyWindow(ago(23 * HOUR + 49 * MIN), NOW)).toBe(true);
    expect(isWithinReplyWindow(ago(REPLY_WINDOW_MS - 1), NOW)).toBe(true);
  });

  it("blocks at and beyond 23h50m", () => {
    expect(isWithinReplyWindow(ago(REPLY_WINDOW_MS), NOW)).toBe(false);
    expect(isWithinReplyWindow(ago(23 * HOUR + 55 * MIN), NOW)).toBe(false);
    expect(isWithinReplyWindow(ago(24 * HOUR), NOW)).toBe(false);
    expect(isWithinReplyWindow(ago(7 * 24 * HOUR), NOW)).toBe(false);
  });

  it("blocks when there has never been an inbound message", () => {
    expect(isWithinReplyWindow(null, NOW)).toBe(false);
    expect(isWithinReplyWindow(undefined, NOW)).toBe(false);
  });

  it("blocks invalid dates", () => {
    expect(isWithinReplyWindow(new Date("nope"), NOW)).toBe(false);
    expect(isWithinReplyWindow(ago(MIN), new Date("nope"))).toBe(false);
  });
});
