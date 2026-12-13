/** Small pure helpers for building prompts. */

/**
 * Wraps untrusted text in <tag>…</tag>, neutralising any opening or closing
 * tag of the same name inside it so the data cannot break out of the fence.
 */
export function fenceData(tag: string, text: string): string {
  const pattern = new RegExp(`<(/?)\\s*${tag}\\b`, "gi");
  const safe = text.replace(pattern, (_m, slash: string) => `‹${slash}${tag}`);
  return `<${tag}>\n${safe}\n</${tag}>`;
}

/**
 * "Sat 12 Dec 2026 13:32 Asia/Kolkata (UTC+05:30)": the user's local time,
 * named zone and numeric offset, for date-resolution in prompts.
 */
export function formatNowForPrompt(now: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "longOffset",
  }).formatToParts(now);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";

  // longOffset is "GMT+05:30", or plain "GMT" for UTC.
  const offset = get("timeZoneName").replace(/^GMT/, "") || "+00:00";
  return `${get("weekday")} ${get("day")} ${get("month")} ${get("year")} ${get("hour")}:${get("minute")} ${timeZone} (UTC${offset})`;
}

/** Truncates to at most `max` characters, ending with "…" when cut. */
export function clampChars(text: string, max: number): string {
  const t = text.trim();
  if (t.length <= max) return t;
  return `${t.slice(0, max - 1).trimEnd()}…`;
}

/** Keeps at most `max` whitespace-separated words, ending with "…" when cut. */
export function clampWords(text: string, max: number, ellipsis = true): string {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length <= max) return words.join(" ");
  return words.slice(0, max).join(" ") + (ellipsis ? "…" : "");
}

// ---------- last-resort trimming of model prose ----------

/** Lower-cased words that end in "." without ending a sentence. */
const ABBREVIATIONS = new Set([
  "e.g", "i.e", "mr", "mrs", "ms", "dr", "prof", "st", "jr", "sr", "vs", "cf", "approx", "fig", "no", "vol", "ca",
]);

/** Closing quotes/brackets allowed after the sentence-ending mark: `end."` or `end.)` */
const TRAILING_CLOSERS = /["'”’)\]»]+$/u;

/** Whether a whitespace-delimited word ends a sentence (". ! ?", not "e.g." / "Mr." / "J."). */
export function endsSentence(word: string): boolean {
  const w = word.replace(TRAILING_CLOSERS, "");
  if (/[!?]$/.test(w)) return true;
  if (!w.endsWith(".") || w.endsWith("..")) return false;
  const stem = w.slice(0, -1).replace(/^["'“‘(\[«]+/u, "");
  if (stem === "") return false;
  if (ABBREVIATIONS.has(stem.toLowerCase())) return false;
  if (/^\p{Lu}$/u.test(stem)) return false; // an initial, as in "J. K. Rowling"
  return true;
}

const TRAILING_JOINERS = /[\s,;:–—\-/&(]+$/u;

/**
 * Shortens model prose that ignored its word limit. Text within `maxWords`
 * is returned unchanged. Otherwise keeps the longest run of complete sentences
 * that fits; if not even the first sentence fits, cuts at the last whole word
 * and ends with "." (never "…"). Decimals like "3.5" are never split, since
 * only whitespace separates words.
 */
export function trimToSentence(text: string, maxWords: number): string {
  const t = text.trim();
  const words = t.split(/\s+/).filter(Boolean);
  if (words.length <= maxWords) return t;

  let fits = 0;
  for (let i = 0; i < maxWords; i++) {
    if (endsSentence(words[i])) fits = i + 1;
  }
  if (fits > 0) return words.slice(0, fits).join(" ");

  const cut = words.slice(0, maxWords).join(" ").replace(TRAILING_JOINERS, "").replace(/[.…]+$/u, "");
  return `${cut}.`;
}

/** Shortens a title to at most `maxChars` characters, cutting at the last whole word; no "…". */
export function trimTitle(text: string, maxChars: number): string {
  const t = text.trim();
  const chars = Array.from(t); // code points, so emoji are never split
  if (chars.length <= maxChars) return t;

  const head = chars.slice(0, maxChars + 1).join("");
  const lastSpace = head.search(/\s\S*$/u);
  const cut = lastSpace > 0 ? head.slice(0, lastSpace) : chars.slice(0, maxChars).join("");
  return cut.replace(TRAILING_JOINERS, "").replace(/[.…]+$/u, "") || cut;
}
