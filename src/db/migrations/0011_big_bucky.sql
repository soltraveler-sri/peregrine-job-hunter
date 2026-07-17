CREATE TABLE "letter_conversations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"job_id" uuid NOT NULL,
	"model" text DEFAULT 'claude-sonnet-5' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"current_draft" text,
	"current_draft_message_id" uuid,
	"slack_channel_id" text,
	"slack_thread_ts" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_message_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "letter_documents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"mime_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"extracted_text" text NOT NULL,
	"token_estimate" integer DEFAULT 0 NOT NULL,
	"original_base64" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "letter_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"conversation_id" uuid NOT NULL,
	"role" text NOT NULL,
	"source" text DEFAULT 'web' NOT NULL,
	"content" text NOT NULL,
	"produced_draft" boolean DEFAULT false NOT NULL,
	"model" text,
	"tokens_in" integer,
	"tokens_out" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "letter_drafts" ADD COLUMN "source" text DEFAULT 'assembled' NOT NULL;--> statement-breakpoint
ALTER TABLE "letter_drafts" ADD COLUMN "conversation_id" uuid;--> statement-breakpoint
ALTER TABLE "letter_drafts" ADD COLUMN "approved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "letter_conversations" ADD CONSTRAINT "letter_conversations_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "letter_messages" ADD CONSTRAINT "letter_messages_conversation_id_letter_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."letter_conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "letter_conversations_job_id_unique" ON "letter_conversations" USING btree ("job_id");--> statement-breakpoint
CREATE UNIQUE INDEX "letter_conversations_slack_thread_unique" ON "letter_conversations" USING btree ("slack_channel_id","slack_thread_ts");--> statement-breakpoint
CREATE INDEX "letter_messages_conversation_idx" ON "letter_messages" USING btree ("conversation_id","created_at");--> statement-breakpoint
ALTER TABLE "letter_drafts" ADD CONSTRAINT "letter_drafts_conversation_id_letter_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."letter_conversations"("id") ON DELETE no action ON UPDATE no action;