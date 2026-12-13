-- Multiple dates per item. Hand-written (drizzle-kit generate --custom): the column is
-- renamed and converted in place, so no data is lost. An existing date (one object)
-- becomes a one-element array; no date (SQL NULL or JSON null) becomes [].
ALTER TABLE "items" RENAME COLUMN "suggested_reminder" TO "suggested_reminders";--> statement-breakpoint
ALTER TABLE "items" ALTER COLUMN "suggested_reminders" SET DATA TYPE jsonb USING (CASE WHEN "suggested_reminders" IS NULL OR jsonb_typeof("suggested_reminders") = 'null' THEN '[]'::jsonb WHEN jsonb_typeof("suggested_reminders") = 'array' THEN "suggested_reminders" ELSE jsonb_build_array("suggested_reminders") END);--> statement-breakpoint
ALTER TABLE "items" ALTER COLUMN "suggested_reminders" SET DEFAULT '[]'::jsonb;--> statement-breakpoint
ALTER TABLE "items" ALTER COLUMN "suggested_reminders" SET NOT NULL;
