import { describe, expect, it } from "vitest";
import { splitMessage } from "@/lib/messaging/text";
import { escapeHtml, toTelegramHtml } from "./format";

describe("toTelegramHtml", () => {
  it("escapes & < > (no HTML injection)", () => {
    expect(toTelegramHtml("<script>alert(1)</script>")).toBe("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(toTelegramHtml("a & b")).toBe("a &amp; b");
    expect(escapeHtml("1 < 2 > 0 &amp;")).toBe("1 &lt; 2 &gt; 0 &amp;amp;");
  });

  it("converts *bold* and _italic_", () => {
    expect(toTelegramHtml("*bold*")).toBe("<b>bold</b>");
    expect(toTelegramHtml("✅ Saved: *Dentist <Fri>* — reply _skip_.")).toBe("✅ Saved: <b>Dentist &lt;Fri&gt;</b> — reply <i>skip</i>.");
    expect(toTelegramHtml("Reply with a number, or *skip*.")).toBe("Reply with a number, or <b>skip</b>.");
  });

  it("leaves an unmatched or mid-word marker literal", () => {
    expect(toTelegramHtml("5 * 3 = 15")).toBe("5 * 3 = 15");
    expect(toTelegramHtml("*not closed")).toBe("*not closed");
    expect(toTelegramHtml("snake_case_name")).toBe("snake_case_name");
    expect(toTelegramHtml("* spaced *")).toBe("* spaced *");
    expect(toTelegramHtml("*two\nlines*")).toBe("*two\nlines*");
  });

  it("never touches URLs (a connect token can contain _)", () => {
    const url = "https://nexus.example/connect?t=ab_cd_ef&x=*y*";
    expect(toTelegramHtml(`Tap: ${url}\n_italic_`)).toBe(`Tap: ${url.replace("&", "&amp;")}\n<i>italic</i>`);
  });

  it("split before converting: every chunk has balanced tags", () => {
    const text = Array.from({ length: 400 }, (_, i) => `*item ${i}* & <x>`).join(" ");
    const chunks = splitMessage(text, 4000).map(toTelegramHtml);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.match(/<b>/g)?.length).toBe(chunk.match(/<\/b>/g)?.length);
      expect(chunk).not.toMatch(/<(?!\/?b>)/);
    }
  });
});
