DROP TABLE "letter_blocks" CASCADE;--> statement-breakpoint
DROP TABLE "letter_conversations" CASCADE;--> statement-breakpoint
DROP TABLE "letter_documents" CASCADE;--> statement-breakpoint
DROP TABLE "letter_drafts" CASCADE;--> statement-breakpoint
DROP TABLE "letter_messages" CASCADE;--> statement-breakpoint
DROP TABLE "operator_files" CASCADE;--> statement-breakpoint
DROP TABLE "slack_event_dedup" CASCADE;--> statement-breakpoint
ALTER TABLE "enrichments" DROP COLUMN "cover_letter_config";--> statement-breakpoint
ALTER TABLE "notifications" DROP COLUMN "slack_channel_id";--> statement-breakpoint
ALTER TABLE "notifications" DROP COLUMN "slack_message_ts";