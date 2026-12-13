/**
 * Our replies use WhatsApp-style *bold* and _italic_. Telegram gets them as
 * parse_mode "HTML": escape & < > first, then turn simple, non-nested,
 * single-line *x* / _x_ into <b>x</b> / <i>x</i>. URLs are left alone (a
 * connect link's token can contain "_"). Anything unmatched stays literal.
 * Call this on each chunk AFTER splitting, so a split never cuts a tag.
 */

const URL_PATTERN = /https?:\/\/\S+/g;

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * WhatsApp's rule: the marker opens after start/space/punctuation, the inner
 * text neither starts nor ends with a space, and it closes before
 * end/space/punctuation.
 */
function convertMarkers(text: string, marker: "*" | "_", tag: "b" | "i"): string {
  const m = marker === "*" ? "\\*" : "_";
  const pattern = new RegExp(`(^|[\\s([{"'])${m}([^${m}\\s](?:[^${m}\\n]*[^${m}\\s])?)${m}(?=$|[\\s.,!?:;)\\]}"'—-])`, "gm");
  return text.replace(pattern, (_all, before: string, inner: string) => `${before}<${tag}>${inner}</${tag}>`);
}

function formatSegment(segment: string): string {
  return convertMarkers(convertMarkers(escapeHtml(segment), "*", "b"), "_", "i");
}

/** Plain reply text → Telegram HTML. */
export function toTelegramHtml(text: string): string {
  let out = "";
  let last = 0;
  for (const match of text.matchAll(URL_PATTERN)) {
    out += formatSegment(text.slice(last, match.index)) + escapeHtml(match[0]);
    last = match.index + match[0].length;
  }
  return out + formatSegment(text.slice(last));
}
