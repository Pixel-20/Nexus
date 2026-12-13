/**
 * Post-migration check for Phase T: every user has a channel and an
 * external_id; old WhatsApp users kept their number (as external_id).
 * Prints counts and masked ids only. `npx tsx scripts/check-channels.ts`
 */
import { config } from "dotenv";
import { neon } from "@neondatabase/serverless";

config({ path: ".env.local", quiet: true });
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is missing (expected in .env.local)");
const sql = neon(url);

const mask = (id: string) => (id.length <= 4 ? "****" : "*".repeat(id.length - 4) + id.slice(-4));

async function main() {
  const users = (await sql`select channel, external_id from users order by created_at`) as { channel: string; external_id: string }[];
  console.log(`users: ${users.length}`);
  for (const u of users) console.log(`  ${u.channel}  ${mask(u.external_id)}`);
  const [counts] = (await sql`select
    (select count(*) from inbound_messages) as inbound,
    (select count(*) from inbound_messages where external_message_id is null) as inbound_missing_id,
    (select count(*) from items where external_message_id is not null) as items_with_message,
    (select count(*) from conversation_questions where cardinality(outbound_message_ids) > 0) as questions_with_ids`) as Record<string, string>[];
  console.log(counts);
  const constraints = await sql`select conname from pg_constraint where conrelid = 'users'::regclass and contype = 'u'`;
  console.log("users unique constraints:", constraints.map((c) => c.conname).join(", "));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
