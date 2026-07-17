CREATE TABLE "slack_event_dedup" (
	"event_id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "slack_channel_id" text;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "slack_message_ts" text;