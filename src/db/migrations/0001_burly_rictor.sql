CREATE TABLE "llm_usage" (
	"day" date NOT NULL,
	"kind" text NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "llm_usage_day_kind_pk" PRIMARY KEY("day","kind")
);
