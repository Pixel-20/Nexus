import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Phase T's hand-written migration must keep every existing row: columns are
 * renamed (never dropped and re-added), and existing users become WhatsApp
 * users through the column default. (Applied to Neon and checked there with
 * scripts/check-channels.ts.)
 */
const sql = readFileSync(join(process.cwd(), "drizzle", "0005_channels.sql"), "utf8");
const statements = sql
  .split("--> statement-breakpoint")
  .map((s) => s.replace(/^--.*$/gm, "").trim())
  .filter(Boolean);

describe("0005_channels migration", () => {
  it("keeps existing users: wa_id is renamed to external_id and they get channel 'whatsapp'", () => {
    expect(statements).toContain(`ALTER TABLE "users" RENAME COLUMN "wa_id" TO "external_id";`);
    expect(statements).toContain(`ALTER TABLE "users" ADD COLUMN "channel" "channel" DEFAULT 'whatsapp' NOT NULL;`);
    // The enum exists before the column that uses it.
    expect(statements.findIndex((s) => s.startsWith("CREATE TYPE"))).toBeLessThan(
      statements.findIndex((s) => s.includes(`ADD COLUMN "channel"`)),
    );
  });

  it("replaces unique(wa_id) with unique(channel, external_id)", () => {
    expect(statements).toContain(`ALTER TABLE "users" DROP CONSTRAINT "users_wa_id_unique";`);
    expect(statements).toContain(
      `ALTER TABLE "users" ADD CONSTRAINT "users_channel_external_id_unique" UNIQUE("channel","external_id");`,
    );
  });

  it("renames the message-id columns in place", () => {
    expect(statements).toContain(`ALTER TABLE "inbound_messages" RENAME COLUMN "wa_message_id" TO "external_message_id";`);
    expect(statements).toContain(`ALTER TABLE "items" RENAME COLUMN "wa_message_id" TO "external_message_id";`);
    expect(statements).toContain(`ALTER TABLE "conversation_questions" RENAME COLUMN "wa_message_ids" TO "outbound_message_ids";`);
  });

  it("never drops a column, table or data", () => {
    expect(sql).not.toMatch(/DROP COLUMN|DROP TABLE|DELETE FROM|TRUNCATE/i);
  });
});
