ALTER TABLE "jobs" ADD COLUMN "normalization_confidence" real;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "normalization_rule" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "filter_outcome" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "filter_flags" jsonb DEFAULT '[]'::jsonb NOT NULL;