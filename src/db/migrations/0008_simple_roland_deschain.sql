CREATE TABLE "feed_sources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"display_name" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"interval_minutes" integer DEFAULT 120 NOT NULL,
	"query" jsonb NOT NULL,
	"cursor" jsonb,
	"last_fetched_at" timestamp with time zone,
	"last_success_at" timestamp with time zone,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "origin" text DEFAULT 'watchlist' NOT NULL;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "discovered_via" text;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "first_discovered_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "poll_runs" ADD COLUMN "feeds_due" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "poll_runs" ADD COLUMN "feeds_polled" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "poll_runs" ADD COLUMN "jobs_seen_feed" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "poll_runs" ADD COLUMN "jobs_new_feed" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "poll_runs" ADD COLUMN "backfilled_enrichments" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "poll_runs" ADD COLUMN "backfilled_classifications" integer DEFAULT 0 NOT NULL;