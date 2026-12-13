-- Phase T: channel-agnostic identity. Hand-written (drizzle-kit generate --custom):
-- renames keep every existing row; existing users become channel 'whatsapp'.
CREATE TYPE "public"."channel" AS ENUM('whatsapp', 'telegram');--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "channel" "channel" DEFAULT 'whatsapp' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" RENAME COLUMN "wa_id" TO "external_id";--> statement-breakpoint
ALTER TABLE "users" DROP CONSTRAINT "users_wa_id_unique";--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_channel_external_id_unique" UNIQUE("channel","external_id");--> statement-breakpoint
ALTER TABLE "inbound_messages" RENAME COLUMN "wa_message_id" TO "external_message_id";--> statement-breakpoint
ALTER TABLE "inbound_messages" RENAME CONSTRAINT "inbound_messages_wa_message_id_unique" TO "inbound_messages_external_message_id_unique";--> statement-breakpoint
ALTER TABLE "items" RENAME COLUMN "wa_message_id" TO "external_message_id";--> statement-breakpoint
ALTER TABLE "conversation_questions" RENAME COLUMN "wa_message_ids" TO "outbound_message_ids";
