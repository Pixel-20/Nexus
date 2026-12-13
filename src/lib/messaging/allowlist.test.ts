import { describe, expect, it } from "vitest";
import { isAllowedSender, maskId } from "./allowlist";

describe("isAllowedSender (per channel)", () => {
  const lists = { whatsapp: ["919876543210"], telegram: ["111222333"] };

  it("allows each id only on its own channel", () => {
    expect(isAllowedSender("whatsapp", "919876543210", lists)).toBe(true);
    expect(isAllowedSender("telegram", "111222333", lists)).toBe(true);
    expect(isAllowedSender("telegram", "919876543210", lists)).toBe(false);
    expect(isAllowedSender("whatsapp", "111222333", lists)).toBe(false);
  });

  it("rejects unknown, partial and empty ids, and a channel with no list", () => {
    expect(isAllowedSender("telegram", "11122233", lists)).toBe(false);
    expect(isAllowedSender("telegram", "", lists)).toBe(false);
    expect(isAllowedSender("telegram", "111222333", { whatsapp: ["919876543210"] })).toBe(false);
  });
});

describe("maskId", () => {
  it("keeps only the last 4 characters", () => {
    expect(maskId("111222333")).toBe("*****2333");
    expect(maskId("123")).toBe("***");
  });
});
