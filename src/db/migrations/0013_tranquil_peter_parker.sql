ALTER TABLE "enrichments" ADD COLUMN "model_score" integer;--> statement-breakpoint
ALTER TABLE "enrichments" ADD COLUMN "track" text;--> statement-breakpoint
ALTER TABLE "enrichments" ADD COLUMN "verdict" jsonb;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "req_key" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "duplicate_of_job_id" uuid;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "jobs_req_key_first_seen_idx" ON "jobs" ("req_key","first_seen_at");
