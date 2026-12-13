import { describe, expect, it } from "vitest";
import { parseAllowedWaIds } from "@/lib/env";
import { isAllowedWaId, maskPhoneForDisplay, maskWaId } from "./allowlist";

describe("allowlist", () => {
  const allowed = parseAllowedWaIds("+919876543210, 14155550123");

  it("allows exact IDs from the parsed env list (leading + stripped)", () => {
    expect(isAllowedWaId("919876543210", allowed)).toBe(true);
    expect(isAllowedWaId("14155550123", allowed)).toBe(true);
  });

  it("rejects unknown, partial, prefixed and empty IDs", () => {
    expect(isAllowedWaId("919876543211", allowed)).toBe(false);
    expect(isAllowedWaId("9876543210", allowed)).toBe(false);
    expect(isAllowedWaId("+919876543210", allowed)).toBe(false);
    expect(isAllowedWaId("", allowed)).toBe(false);
  });

  it("rejects malformed ALLOWED_WA_IDS", () => {
    expect(() => parseAllowedWaIds("")).toThrow();
    expect(() => parseAllowedWaIds("91 98765 43210")).toThrow();
    expect(() => parseAllowedWaIds("abc")).toThrow();
  });
});

describe("maskWaId", () => {
  it("keeps only the last 4 digits", () => {
    expect(maskWaId("919876543210")).toBe("********3210");
    expect(maskWaId("1234")).toBe("****");
    expect(maskWaId("")).toBe("");
  });
});

describe("maskPhoneForDisplay", () => {
  it("shows only the last 4 digits, with a fixed-width mask", () => {
    expect(maskPhoneForDisplay("919876541234")).toBe("+•••••1234");
    expect(maskPhoneForDisplay("14155551234")).toBe("+•••••1234");
  });
});
