import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { safeEqual, verifySignature } from "./verify";

const SECRET = "app-secret-123";
const BODY = JSON.stringify({ object: "whatsapp_business_account", entry: [] });
const sign = (body: string, secret = SECRET) =>
  "sha256=" + createHmac("sha256", secret).update(body, "utf8").digest("hex");

describe("verifySignature", () => {
  it("accepts a valid signature", () => {
    expect(verifySignature(BODY, sign(BODY), SECRET)).toBe(true);
  });

  it("accepts uppercase hex and surrounding whitespace", () => {
    const header = sign(BODY).replace(/^sha256=/, "");
    expect(verifySignature(BODY, `  sha256=${header.toUpperCase()} `, SECRET)).toBe(true);
  });

  it("accepts a valid signature over non-ASCII bodies", () => {
    const body = JSON.stringify({ text: "नमस्ते 👋" });
    expect(verifySignature(body, sign(body), SECRET)).toBe(true);
  });

  it("rejects a signature made with the wrong secret", () => {
    expect(verifySignature(BODY, sign(BODY, "other-secret"), SECRET)).toBe(false);
  });

  it("rejects a tampered body", () => {
    expect(verifySignature(BODY + " ", sign(BODY), SECRET)).toBe(false);
    expect(verifySignature(BODY.replace("entry", "entrY"), sign(BODY), SECRET)).toBe(false);
  });

  it("rejects a missing header", () => {
    expect(verifySignature(BODY, null, SECRET)).toBe(false);
    expect(verifySignature(BODY, "", SECRET)).toBe(false);
  });

  it("rejects malformed headers without throwing", () => {
    const hex = sign(BODY).slice("sha256=".length);
    for (const header of [
      hex, // no prefix
      `sha1=${hex}`, // wrong algorithm
      `sha256=${hex.slice(0, -2)}`, // too short
      `sha256=${hex}00`, // too long
      `sha256=${"z".repeat(64)}`, // not hex
      "sha256=",
      "garbage",
    ]) {
      expect(verifySignature(BODY, header, SECRET)).toBe(false);
    }
  });

  it("rejects when the app secret is empty", () => {
    expect(verifySignature(BODY, sign(BODY, ""), "")).toBe(false);
  });
});

describe("safeEqual", () => {
  it("compares strings of any length", () => {
    expect(safeEqual("token", "token")).toBe(true);
    expect(safeEqual("token", "token2")).toBe(false);
    expect(safeEqual("", "x")).toBe(false);
  });
});
