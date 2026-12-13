/**
 * Real-Gemini eval of understand(): dates (suggested_reminder / date_question)
 * and summary length. Mocked tests can't prove model behaviour; this can.
 *
 *   npx tsx scripts/eval-understand.ts
 *
 * "Now" is pinned to Sun 13 Dec 2026 10:00 Asia/Kolkata so expected dates are
 * fixed. Prints each case's output next to what is expected, then a summary
 * table. Dates are checked automatically; titles and summaries are for eyeballing.
 */
import { config } from "dotenv";

config({ path: ".env.local", quiet: true });

const NOW = new Date("2026-12-13T10:00:00+05:30"); // a Sunday
const TZ = "Asia/Kolkata";
/** One at a time: the free tier rate-limits bursts (429) and the fast model sheds load (503). */
const CONCURRENCY = 1;
const RETRY_DELAYS_MS = [15_000, 45_000];

type Expect =
  | { kind: "reminder"; date: string; allDay: boolean }
  | { kind: "question" }
  /** Either a date question or a reminder on `date` is acceptable. */
  | { kind: "either"; date: string }
  | { kind: "none" };

type Case = { text: string; expect: Expect; summary: "one" | "multi"; why: string };

const LONG_ARTICLE = `Rust's ownership model replaces a garbage collector with a set of compile-time rules. Every value has a single owner, and when the owner goes out of scope the value is dropped. Values can be borrowed immutably by any number of readers, or mutably by exactly one writer, but never both at once. The borrow checker enforces these rules before the program runs, which eliminates data races and use-after-free bugs. Lifetimes describe how long references stay valid, and the compiler infers most of them. The trade-off is a steeper learning curve: newcomers often fight the borrow checker until the patterns become familiar, after which many report writing safer concurrent code with confidence.`;

const CASES: Case[] = [
  { text: "try the new Kafka course on Saturday", expect: { kind: "reminder", date: "2026-12-19", allDay: true }, summary: "one", why: "weekday → next Saturday, no time" },
  { text: "exam on 20th", expect: { kind: "either", date: "2026-12-20" }, summary: "one", why: "no month: ask, or the next 20th" },
  { text: "call mom tomorrow", expect: { kind: "reminder", date: "2026-12-14", allDay: true }, summary: "one", why: "tomorrow, no time" },
  { text: "kal gym jaana hai", expect: { kind: "reminder", date: "2026-12-14", allDay: true }, summary: "one", why: "Hindi 'kal' = tomorrow" },
  { text: "Idea: an app that turns my voice notes into flashcards for revision", expect: { kind: "none" }, summary: "one", why: "plain idea, no day" },
  { text: LONG_ARTICLE, expect: { kind: "none" }, summary: "multi", why: "long article: 2–4 sentences, ≤90 words" },
  { text: "dentist appointment next Monday at 5pm", expect: { kind: "reminder", date: "2026-12-14", allDay: false }, summary: "one", why: "next upcoming Monday, timed" },
  { text: "Sunday brunch with Riya", expect: { kind: "question" }, summary: "one", why: "today is Sunday → ambiguous" },
  { text: "submit tax documents by 20 Dec", expect: { kind: "reminder", date: "2026-12-20", allDay: true }, summary: "one", why: "explicit date" },
  { text: "pay rent on the 5th", expect: { kind: "question" }, summary: "one", why: "the 5th, no month" },
  { text: "team meeting tomorrow at 8", expect: { kind: "question" }, summary: "one", why: "8 am or pm?" },
  { text: "Book recommendation from Riya: The Pragmatic Programmer, she says it changed how she codes", expect: { kind: "none" }, summary: "one", why: "no day mentioned" },
];

async function main() {
  const { understand } = await import("@/lib/ai/understand");
  const { endsSentence } = await import("@/lib/ai/prompt");
  const { localDate, formatReminderTime } = await import("@/lib/calendar/event");
  const { SOURCE_LABELS } = await import("@/lib/ingest/item");
  type U = Awaited<ReturnType<typeof understand>>;

  const sentences = (s: string) => s.split(/\s+/).filter((w) => w && endsSentence(w)).length || 1;
  const words = (s: string) => s.split(/\s+/).filter(Boolean).length;
  const dateOf = (iso: string) => localDate(new Date(iso), TZ);

  function checkDate(e: Expect, u: U): boolean {
    const r = u.suggested_reminder;
    const dq = u.date_question;
    switch (e.kind) {
      case "none":
        return !r && !dq;
      case "question":
        return !r && Boolean(dq);
      case "reminder":
        return !dq && Boolean(r) && dateOf(r!.startAt) === e.date && r!.allDay === e.allDay;
      case "either":
        return Boolean(dq) || (Boolean(r) && dateOf(r!.startAt) === e.date);
    }
  }

  function describeExpect(e: Expect): string {
    switch (e.kind) {
      case "none":
        return "no reminder, no question";
      case "question":
        return "date_question";
      case "reminder":
        return `reminder ${e.date}${e.allDay ? " (all day)" : " (timed)"}`;
      case "either":
        return `date_question, or reminder ${e.date}`;
    }
  }

  const results: (U | Error)[] = new Array(CASES.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < CASES.length) {
        const i = next++;
        for (let attempt = 0; ; attempt++) {
          try {
            results[i] = await understand(CASES[i].text, { now: NOW, timezone: TZ, sourceLabel: SOURCE_LABELS.text });
            break;
          } catch (err) {
            const status = (err as { status?: number }).status;
            const delay = RETRY_DELAYS_MS[attempt];
            if ((status === 429 || status === 503) && delay) {
              console.warn(`case ${i + 1}: HTTP ${status}, retrying in ${delay / 1000}s`);
              await new Promise((r) => setTimeout(r, delay));
              continue;
            }
            results[i] = err as Error;
            break;
          }
        }
      }
    }),
  );

  console.log(`\nNow: Sun 13 Dec 2026 10:00 ${TZ}\n`);
  const rows: string[][] = [];
  CASES.forEach((c, i) => {
    const u = results[i];
    const input = c.text.length > 60 ? `${c.text.slice(0, 57)}…` : c.text;
    console.log(`── ${i + 1}. ${input}`);
    console.log(`   expect:   ${describeExpect(c.expect)}; summary ${c.summary === "one" ? "1 sentence" : "2–4 sentences, ≤90 words"}  (${c.why})`);
    if (u instanceof Error) {
      console.log(`   ERROR:    ${u.name}: ${u.message.slice(0, 200)}\n`);
      rows.push([String(i + 1), input, "ERROR", "", ""]);
      return;
    }
    const r = u.suggested_reminder;
    const dq = u.date_question;
    console.log(`   title:    ${u.title}`);
    console.log(`   summary:  ${u.summary}`);
    console.log(`   reminder: ${r ? `${formatReminderTime(new Date(r.startAt), TZ, r.allDay)} — "${r.title}" (${r.startAt}${r.allDay ? ", all day" : ""})` : "null"}`);
    console.log(`   question: ${dq ? `${dq.question} [${dq.options.map((o) => formatReminderTime(new Date(o.startAt), TZ, o.allDay)).join(" | ")}]` : "null"}`);

    const n = sentences(u.summary);
    const w = words(u.summary);
    const lengthOk = c.summary === "one" ? n === 1 : n >= 2 && n <= 4 && w <= 90;
    const dateOk = checkDate(c.expect, u);
    console.log(`   check:    date ${dateOk ? "✓" : "✗"} · summary ${n} sentence(s), ${w} words ${lengthOk ? "✓" : "✗"}\n`);
    const got = r ? `reminder ${dateOf(r.startAt)}${r.allDay ? "" : " timed"}` : dq ? "date_question" : "none";
    rows.push([String(i + 1), input.slice(0, 38), got, dateOk ? "✓" : "✗", `${n}s/${w}w ${lengthOk ? "✓" : "✗"}`]);
  });

  const header = ["#", "input", "got", "date", "summary"];
  const widths = header.map((h, col) => Math.max(h.length, ...rows.map((r) => r[col].length)));
  const line = (cells: string[]) => cells.map((c, col) => c.padEnd(widths[col])).join(" │ ");
  console.log(line(header));
  console.log(widths.map((w) => "─".repeat(w)).join("─┼─"));
  rows.forEach((r) => console.log(line(r)));
  const passed = rows.filter((r) => r[3] === "✓" && r[4].endsWith("✓")).length;
  console.log(`\n${passed}/${CASES.length} cases pass both checks`);
}

main().catch((err) => {
  console.error(err instanceof Error ? `${err.name}: ${err.message}` : err);
  process.exit(1);
});
