import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reminders } from "@/lib/db/schema";
import { argsOf, createFakeDb, renderSql } from "@/test/fake-db";

const fake = createFakeDb();
vi.mock("@/lib/db/client", () => ({ getDb: () => fake.db }));
vi.mock("@/lib/env", () => ({ env: { CHANNEL: "telegram", DEFAULT_TIMEZONE: "Asia/Kolkata" } }));

const { createRemindersForItem, itemRemindersReply, latestRemindableItem, unaddedDates } = await import("./item-reminder");
const { runCommand, NOTHING_TO_REMIND_REPLY } = await import("@/lib/commands/router");

const USER = "00000000-0000-4000-8000-000000000001";
const TZ = "Asia/Kolkata";
const NOW = new Date("2026-12-13T10:00:00+05:30");
const PROPOSAL = { title: "Submit research proposal", startAt: "2026-12-15T00:00:00+05:30", allDay: true };
const MOVIES = { title: "Movies", startAt: "2026-12-18T19:00:00+05:30", allDay: false };
const existingFor = (d: typeof PROPOSAL, id = "rem-0", status = "scheduled") => ({
  id,
  status,
  title: d.title,
  startAt: new Date(d.startAt),
  allDay: d.allDay,
});

const insertedTitles = () =>
  fake.ops.filter((o) => o.kind === "insert" && o.table === reminders).map((o) => (argsOf(o, "values")?.[0] as { title: string }).title);

beforeEach(() => {
  fake.reset();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => vi.useRealTimers());

describe("createRemindersForItem", () => {
  it("one reminders row per date, each with its own title, linked to the item", async () => {
    fake.queue([{ id: "item-1", timezone: TZ }], [], [{ id: "rem-1", status: "pending_calendar" }], [{ id: "rem-2", status: "pending_calendar" }]);
    const result = await createRemindersForItem(USER, "item-1", [PROPOSAL, MOVIES], NOW);
    expect(insertedTitles()).toEqual(["Submit research proposal", "Movies"]);
    const values = fake.ops.filter((o) => o.kind === "insert").map((o) => argsOf(o, "values")?.[0]);
    expect(values[1]).toMatchObject({ userId: USER, itemId: "item-1", startAt: new Date(MOVIES.startAt), allDay: false, timezone: TZ });
    expect(itemRemindersReply(result)).toEqual({
      reply: "Adding 2 dates to Google Calendar…\n• *Submit research proposal* — Tue 15 Dec\n• *Movies* — Fri 18 Dec, 7:00 PM",
      reminderCreatedIds: ["rem-1", "rem-2"],
    });
  });

  it("skips dates already on the calendar and past ones, and says so", async () => {
    const past = { title: "Old thing", startAt: "2026-12-01T00:00:00+05:30", allDay: true };
    fake.queue([{ id: "item-1", timezone: TZ }], [existingFor(PROPOSAL)], [{ id: "rem-2", status: "pending_calendar" }]);
    const result = await createRemindersForItem(USER, "item-1", [PROPOSAL, MOVIES, past], NOW);
    expect(insertedTitles()).toEqual(["Movies"]);
    expect(itemRemindersReply(result)).toEqual({
      reply: [
        "Adding *Movies* (Fri 18 Dec, 7:00 PM) to Google Calendar…",
        "*Submit research proposal* is already on your calendar (Tue 15 Dec).",
        "*Old thing* (Tue 1 Dec) has already passed, so I didn't add it.",
      ].join("\n"),
      reminderCreatedIds: ["rem-2"],
    });
  });

  it("an archived or missing item creates nothing", async () => {
    fake.queue([]);
    expect(await createRemindersForItem(USER, "item-1", [PROPOSAL], NOW)).toEqual({ status: "no_item" });
    expect(itemRemindersReply({ status: "no_item" }).reply).toBe("I couldn't find that date any more.");
  });

  it("one date keeps the one-date wording", () => {
    expect(
      itemRemindersReply({ status: "ok", dates: [{ status: "past", title: "x", when: "Tue 1 Dec" }] }).reply,
    ).toBe("That date has already passed, so I didn't add it.");
  });
});

describe("remind: every not-yet-added date of the last item", () => {
  it("unaddedDates leaves out dates with a reminder and past ones", () => {
    const past = { ...PROPOSAL, startAt: "2026-12-01T00:00:00+05:30" };
    expect(unaddedDates([PROPOSAL, MOVIES, past], [existingFor(PROPOSAL)], NOW, TZ)).toEqual([MOVIES]);
  });

  it("latestRemindableItem: the newest item with dates still to add, filtered by user", async () => {
    fake.queue(
      [
        { id: "item-new", suggestedReminders: [PROPOSAL], timezone: TZ },
        { id: "item-old", suggestedReminders: [PROPOSAL, MOVIES], timezone: TZ },
      ],
      [{ itemId: "item-new", ...existingFor(PROPOSAL) }],
    );
    expect(await latestRemindableItem(USER, NOW)).toEqual({ itemId: "item-old", dates: [PROPOSAL, MOVIES] });
    for (const op of fake.ops) expect(renderSql(argsOf(op, "where")?.[0]).params).toContain(USER);
    expect(renderSql(argsOf(fake.ops[0], "where")?.[0]).sql).toContain('jsonb_array_length("items"."suggested_reminders") > 0');
  });

  it("'remind' with two dates adds both, each with its own title", async () => {
    fake.queue(
      [{ id: "item-1", suggestedReminders: [PROPOSAL, MOVIES], timezone: TZ }], // latest item
      [], // no reminders yet
      [{ id: "item-1", timezone: TZ }], // the item, for creating
      [], // existing reminders
      [{ id: "rem-1", status: "pending_calendar" }],
      [{ id: "rem-2", status: "pending_calendar" }],
    );
    const result = await runCommand("remind", { userId: USER });
    expect(insertedTitles()).toEqual(["Submit research proposal", "Movies"]);
    expect(result.reminderCreatedIds).toEqual(["rem-1", "rem-2"]);
    expect(result.reply).toMatch(/^Adding 2 dates to Google Calendar…/);
  });

  it("'remind' after one of the two was added adds only the other", async () => {
    fake.queue(
      [{ id: "item-1", suggestedReminders: [PROPOSAL, MOVIES], timezone: TZ }],
      [{ itemId: "item-1", ...existingFor(PROPOSAL) }],
      [{ id: "item-1", timezone: TZ }],
      [existingFor(PROPOSAL)],
      [{ id: "rem-2", status: "pending_calendar" }],
    );
    const result = await runCommand("remind", { userId: USER });
    expect(insertedTitles()).toEqual(["Movies"]);
    expect(result).toEqual({ reply: "Adding *Movies* (Fri 18 Dec, 7:00 PM) to Google Calendar…", reminderCreatedIds: ["rem-2"] });
  });

  it("nothing left to add", async () => {
    fake.queue([]);
    expect(await runCommand("remind", { userId: USER })).toEqual({ reply: NOTHING_TO_REMIND_REPLY });
  });
});
