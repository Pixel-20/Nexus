CREATE TYPE "public"."question_kind" AS ENUM('intent_unclear', 'offer_reminder', 'date_pick', 'link_note');--> statement-breakpoint
CREATE TYPE "public"."question_status" AS ENUM('open', 'answered', 'superseded', 'expired', 'cancelled');--> statement-breakpoint
ALTER TYPE "public"."inbound_type" ADD VALUE 'interactive' BEFORE 'other';--> statement-breakpoint
CREATE TABLE "conversation_questions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" "question_kind" NOT NULL,
	"question" text NOT NULL,
	"options" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"context" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" "question_status" DEFAULT 'open' NOT NULL,
	"wa_message_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"rounds" integer DEFAULT 1 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "last_list" jsonb;--> statement-breakpoint
ALTER TABLE "conversation_questions" ADD CONSTRAINT "conversation_questions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "conversation_questions_one_open_idx" ON "conversation_questions" USING btree ("user_id") WHERE status = 'open';--> statement-breakpoint
CREATE INDEX "conversation_questions_user_created_idx" ON "conversation_questions" USING btree ("user_id","created_at" DESC NULLS LAST);