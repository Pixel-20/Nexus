import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * 0007 turns items.suggested_reminder (one object or NULL) into
 * suggested_reminders (a jsonb array) without losing data: the column is
 * renamed and converted in place by a USING expression. The expression's
 * cases are checked here; drizzle-kit generate must see no further changes
 * (the 0007 snapshot matches schema.ts).
 */
const sql = readFileSync(join(process.cwd(), "drizzle", "0007_suggested_reminders.sql"), "utf8");
const statements = sql
  .split("--> statement-breakpoint")
  .map((s) => s.replace(/^--.*$/gm, "").trim())
  .filter(Boolean);
const snapshot = JSON.parse(readFileSync(join(process.cwd(), "drizzle", "meta", "0007_snapshot.json"), "utf8"));
const journal = JSON.parse(readFileSync(join(process.cwd(), "drizzle", "meta", "_journal.json"), "utf8"));

/** The USING expression, evaluated in JS for one old value (what Postgres does per row). */
function wrap(old: unknown): unknown {
  if (old === null || old === undefined) return []; // SQL NULL or JSON null
  if (Array.isArray(old)) return old;
  return [old];
}

describe("0007_suggested_reminders migration", () => {
  it("renames the column in place (never drops it), so existing values are kept", () => {
    expect(statements[0]).toBe(`ALTER TABLE "items" RENAME COLUMN "suggested_reminder" TO "suggested_reminders";`);
    expect(sql).not.toMatch(/DROP COLUMN|DROP TABLE|DELETE FROM|TRUNCATE/i);
  });

  it("wraps an existing date in an array; NULL / JSON null become []", () => {
    const using = statements.find((s) => s.includes("USING"));
    expect(using).toContain(`ALTER COLUMN "suggested_reminders" SET DATA TYPE jsonb USING`);
    expect(using).toContain(`WHEN "suggested_reminders" IS NULL OR jsonb_typeof("suggested_reminders") = 'null' THEN '[]'::jsonb`);
    expect(using).toContain(`WHEN jsonb_typeof("suggested_reminders") = 'array' THEN "suggested_reminders"`);
    expect(using).toContain(`ELSE jsonb_build_array("suggested_reminders")`);

    const old = { title: "GATE registration", startAt: "2026-12-19T00:00:00+05:30", allDay: true };
    expect(wrap(old)).toEqual([old]);
    expect(wrap(null)).toEqual([]);
    expect(wrap([old])).toEqual([old]);
  });

  it("then sets the default [] and NOT NULL, after the conversion", () => {
    const i = (needle: string) => statements.findIndex((s) => s.includes(needle));
    expect(i("SET DEFAULT '[]'::jsonb")).toBeGreaterThan(i("USING"));
    expect(i("SET NOT NULL")).toBeGreaterThan(i("USING"));
  });

  it("the snapshot matches schema.ts (so drizzle-kit generate finds nothing new) and the journal lists it", () => {
    const columns = snapshot.tables["public.items"].columns;
    expect(columns.suggested_reminder).toBeUndefined();
    expect(columns.suggested_reminders).toEqual({
      name: "suggested_reminders",
      type: "jsonb",
      primaryKey: false,
      notNull: true,
      default: "'[]'::jsonb",
    });
    expect(journal.entries.map((e: { tag: string }) => e.tag)).toEqual(expect.arrayContaining(["0006_wait_notice", "0007_suggested_reminders"]));
  });
});
