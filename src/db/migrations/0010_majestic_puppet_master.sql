CREATE TABLE "steering_invocations" (
	"record_id" text PRIMARY KEY NOT NULL,
	"sequence" bigint NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"surface_ref" text,
	"initiator" jsonb NOT NULL,
	"intent" jsonb NOT NULL,
	"approval_state" text DEFAULT 'not-required' NOT NULL,
	"approval_metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"policy_decisions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"disclosures" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"undo_attempts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"schema_version" text DEFAULT 'steerable-ledger.v0' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "steering_steps" (
	"step_id" text PRIMARY KEY NOT NULL,
	"invocation_id" text NOT NULL,
	"step_order" integer NOT NULL,
	"action_id" text NOT NULL,
	"params" jsonb NOT NULL,
	"status" text NOT NULL,
	"writes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"undo_handle" jsonb NOT NULL,
	"result" jsonb,
	"error" text,
	"observations" jsonb,
	"repair_of" text
);
--> statement-breakpoint
ALTER TABLE "steering_steps" ADD CONSTRAINT "steering_steps_invocation_id_steering_invocations_record_id_fk" FOREIGN KEY ("invocation_id") REFERENCES "public"."steering_invocations"("record_id") ON DELETE cascade ON UPDATE no action;