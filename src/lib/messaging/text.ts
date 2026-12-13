/** Meta's text body limit is 4096; we stay under it. */
export const MAX_MESSAGE_LENGTH = 4000;

/**
 * Splits a reply into chunks of at most `max` UTF-16 code units, preferring
 * paragraph, then line, then word boundaries in the second half of each chunk,
 * and never cutting a surrogate pair (emoji) in half.
 */
export function splitMessage(text: string, max: number = MAX_MESSAGE_LENGTH): string[] {
  if (!Number.isInteger(max) || max < 2) throw new Error("max must be an integer >= 2");
  const chunks: string[] = [];
  let rest = text.trim();

  while (rest.length > max) {
    const cut = findCut(rest, max);
    const chunk = rest.slice(0, cut).trimEnd();
    if (chunk) chunks.push(chunk);
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

function findCut(text: string, max: number): number {
  const window = text.slice(0, max + 1); // +1 so a separator right at `max` counts
  const minCut = Math.floor(max / 2);
  for (const sep of ["\n\n", "\n", " "]) {
    const at = window.lastIndexOf(sep);
    if (at >= minCut && at <= max) return at;
  }
  // Hard cut; step back if it would split a surrogate pair.
  const code = text.charCodeAt(max - 1);
  return code >= 0xd800 && code <= 0xdbff ? max - 1 : max;
}

export const PENDING_NOTE_SEPARATOR = "—";

/** Appends undelivered notes to a reply under a "—" line. */
export function formatWithPendingNotes(text: string, notes: readonly string[]): string {
  if (notes.length === 0) return text;
  return `${text}\n\n${PENDING_NOTE_SEPARATOR}\n${notes.join("\n\n")}`;
}
