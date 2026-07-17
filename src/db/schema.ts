import {
  bigint,
  boolean,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { FeedCursor, FeedQuery } from "@/adapters/types";

/**
 * Database schema per DESIGN.md §4.3.
 *
 * Enumerated values use text columns constrained at the type level (and by
 * Zod at the boundaries) rather than Postgres enums, so adding a value is a
 * code change instead of a migration.
 */

export const ATS_TYPES = [
  "greenhouse",
  "lever",
  "ashby",
  "breezy",
  "smartrecruiters",
  "workday",
  "unknown",
] as const;
export const COMPANY_TIERS = ["A", "B"] as const;
/**
 * `discovered` and `ignored` are Layer-2 additions (DESIGN-V2 §4.2). Because
 * statuses are text columns (no Postgres enum), adding values is a code-level
 * change with no SQL migration. Semantics:
 *   - discovered = created from a feed, never polled (origin 'discovered')
 *   - ignored    = operator dismissed the company prospect from the discovery
 *                  queue (kept so re-discovery doesn't resurface it)
 * Promotion sets status 'active' (origin stays 'discovered'); resolver failure
 * on promotion sets 'resolve_failed' as usual.
 */
export const COMPANY_STATUSES = [
  "active",
  "paused",
  "resolve_failed",
  "discovered",
  "ignored",
] as const;
/** How a company entered the system (DESIGN-V2 §2.2, §4.2). */
export const COMPANY_ORIGINS = ["watchlist", "discovered"] as const;
export const WORKPLACE_TYPES = ["remote", "hybrid", "onsite", "unknown"] as const;
export const LOCATION_ELIGIBILITIES = [
  "eligible",
  "soft",
  "exceptional_only",
  "ineligible",
  "unknown",
] as const;
export const EMPLOYMENT_TYPES = [
  "full_time",
  "part_time",
  "contract",
  "intern",
  "unknown",
] as const;
export const NORMALIZATION_METHODS = ["rules", "classifier"] as const;
export const JOB_STATUSES = [
  "new",
  "alerted",
  "digested",
  "applied",
  "dismissed",
  "archived",
] as const;
export const FILTER_OUTCOMES = [
  "passed",
  "hard_excluded",
  "title_mismatch",
  "wrong_type",
  "ineligible_location",
  // Freshness gate (DESIGN-V2 §5.6): the posting is older than the ingest-age
  // ceiling (or its age is unknown on a company's first/baseline poll), so it
  // is never classified, enriched, or notified — it grounds the baseline
  // silently. A text column, so adding this value needs no SQL migration.
  "stale",
] as const;
export const JOB_ROUTES = ["instant", "digest", "none"] as const;
export const NOTIFICATION_CHANNELS = ["slack"] as const;
export const NOTIFICATION_TYPES = ["instant", "digest"] as const;

/**
 * Application-funnel stages — an OPERATOR-ONLY organization overlay, wholly
 * independent of the pipeline lifecycle `jobs.status`. The pipeline never
 * reads or writes `track_status`, so filing a job into the funnel cannot
 * affect polling, filtering, enrichment, routing, digests, or alerts. Null =
 * untracked (the default for every pipeline job). Manually-added applications
 * (see `trackedApplications`) always carry a stage. Text column, so adding a
 * stage is a code change with no SQL migration.
 */
export const TRACK_STATUSES = [
  "saved",
  "applied",
  "interviewing",
  "offer",
  "rejected",
] as const;

export const companies = pgTable("companies", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  careersUrl: text("careers_url").notNull(),
  atsType: text("ats_type", { enum: ATS_TYPES }).notNull().default("unknown"),
  atsSlug: text("ats_slug"),
  tier: text("tier", { enum: COMPANY_TIERS }).notNull().default("B"),
  industryTags: text("industry_tags").array().notNull().default([]),
  stage: text("stage"),
  notes: text("notes"),
  status: text("status", { enum: COMPANY_STATUSES }).notNull().default("active"),
  /** watchlist (operator-curated) vs discovered (surfaced by a feed). */
  origin: text("origin", { enum: COMPANY_ORIGINS }).notNull().default("watchlist"),
  /** Feed adapter id that first surfaced a discovered company (null for watchlist rows). */
  discoveredVia: text("discovered_via"),
  firstDiscoveredAt: timestamp("first_discovered_at", { withTimezone: true }),
  lastPolledAt: timestamp("last_polled_at", { withTimezone: true }),
  lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
  consecutiveFailures: integer("consecutive_failures").notNull().default(0),
  /** Background ATS-resolution attempts for resolve_failed companies (poll-tick auto-retry, capped). */
  resolveAttempts: integer("resolve_attempts").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const jobs = pgTable("jobs", {
  id: uuid("id").primaryKey().defaultRandom(),
  fingerprint: text("fingerprint").notNull().unique(),
  companyId: uuid("company_id")
    .notNull()
    .references(() => companies.id),
  source: text("source").notNull(),
  title: text("title").notNull(),
  locations: jsonb("locations").$type<string[]>().notNull().default([]),
  workplaceType: text("workplace_type", { enum: WORKPLACE_TYPES })
    .notNull()
    .default("unknown"),
  locationEligibility: text("location_eligibility", { enum: LOCATION_ELIGIBILITIES })
    .notNull()
    .default("unknown"),
  employmentType: text("employment_type", { enum: EMPLOYMENT_TYPES })
    .notNull()
    .default("unknown"),
  compMin: integer("comp_min"),
  compMax: integer("comp_max"),
  compCurrency: text("comp_currency"),
  descriptionHtml: text("description_html").notNull().default(""),
  applyUrl: text("apply_url").notNull(),
  postedAt: timestamp("posted_at", { withTimezone: true }),
  firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
  closedAt: timestamp("closed_at", { withTimezone: true }),
  normalizationMethod: text("normalization_method", { enum: NORMALIZATION_METHODS }),
  normalizationConfidence: real("normalization_confidence"),
  normalizationRule: text("normalization_rule"),
  // Rules-filter result (§7, written by the pipeline; null until processed).
  filterOutcome: text("filter_outcome", { enum: FILTER_OUTCOMES }),
  filterFlags: jsonb("filter_flags").$type<string[]>().notNull().default([]),
  // Routing decision (§7-8, written after enrichment; null until routed).
  route: text("route", { enum: JOB_ROUTES }),
  status: text("status", { enum: JOB_STATUSES }).notNull().default("new"),
  /**
   * Operator-only application-funnel stage (null = untracked). INERT to the
   * pipeline: no poll/filter/enrich/route/digest/alert path reads or writes
   * this — it exists purely so the Intercepts "Funnel" board can file a
   * pipeline job alongside manually-added ones. Set from the board, never by
   * the pipeline. See TRACK_STATUSES.
   */
  trackStatus: text("track_status", { enum: TRACK_STATUSES }),
  statusChangedAt: timestamp("status_changed_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  raw: jsonb("raw").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const enrichments = pgTable("enrichments", {
  id: uuid("id").primaryKey().defaultRandom(),
  jobId: uuid("job_id")
    .notNull()
    .references(() => jobs.id),
  // Nullable: enrichment_failed rows are stored with score = null (§8).
  score: integer("score"),
  rationale: text("rationale"),
  coverLetterConfig: jsonb("cover_letter_config"),
  flags: jsonb("flags").$type<Record<string, unknown>>().notNull().default({}),
  model: text("model"),
  tokensIn: integer("tokens_in"),
  tokensOut: integer("tokens_out"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const notifications = pgTable(
  "notifications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    jobId: uuid("job_id")
      .notNull()
      .references(() => jobs.id),
    channel: text("channel", { enum: NOTIFICATION_CHANNELS }).notNull().default("slack"),
    type: text("type", { enum: NOTIFICATION_TYPES }).notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    payload: jsonb("payload"),
    // Slack Phase 2 (V5 §5.4): when an instant alert is sent via the bot's
    // chat.postMessage (rather than the incoming webhook), the returned message
    // ts + channel are captured here so a "Cover letter" thread can attach under
    // the alert. Both null on webhook-sent alerts and on digests (no thread).
    slackChannelId: text("slack_channel_id"),
    slackMessageTs: text("slack_message_ts"),
  },
  (table) => [
    // Structural guarantee against duplicate alerts (§4.3).
    uniqueIndex("notifications_job_id_type_unique").on(table.jobId, table.type),
  ],
);

/**
 * Slack Events API dedupe (V5 §5.5). Slack retries events (X-Slack-Retry-Num)
 * and the 3s-ack + after() pattern means a retry can arrive while the first
 * run is still working. Persisting processed event ids here makes the events
 * handler idempotent: an id already present is a no-op. Additive, tiny, and
 * self-pruning is left to a later sweep (rows are ~40 bytes).
 */
export const slackEventDedup = pgTable("slack_event_dedup", {
  eventId: text("event_id").primaryKey(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type SlackEventDedupRecord = typeof slackEventDedup.$inferSelect;

export const pollRuns = pgTable("poll_runs", {
  id: uuid("id").primaryKey().defaultRandom(),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  companiesDue: integer("companies_due").notNull().default(0),
  companiesPolled: integer("companies_polled").notNull().default(0),
  jobsSeen: integer("jobs_seen").notNull().default(0),
  jobsNew: integer("jobs_new").notNull().default(0),
  errors: jsonb("errors")
    // Feed errors reuse this array with the feed-source id in the companyId
    // slot, prefixed "feed:" (DESIGN-V2 §4.2) — ops rendering splits on it.
    .$type<Array<{ companyId: string; message: string }>>()
    .notNull()
    .default([]),
  llmCallsClassifier: integer("llm_calls_classifier").notNull().default(0),
  llmCallsEnrichment: integer("llm_calls_enrichment").notNull().default(0),
  // Layer-2 feed orchestration counters (DESIGN-V2 §4.2) — populated in V2-2.
  feedsDue: integer("feeds_due").notNull().default(0),
  feedsPolled: integer("feeds_polled").notNull().default(0),
  jobsSeenFeed: integer("jobs_seen_feed").notNull().default(0),
  jobsNewFeed: integer("jobs_new_feed").notNull().default(0),
  // Backfill counters (DESIGN-V2 §6) — populated this PR.
  backfilledEnrichments: integer("backfilled_enrichments").notNull().default(0),
  backfilledClassifications: integer("backfilled_classifications").notNull().default(0),
});

/**
 * Feed sources (DESIGN-V2 §4.2) — aggregated job providers polled on their
 * own cadence in the feeds phase of each run. One row per provider instance.
 * Defined this PR; orchestrated in V2-2. Backoff matches companies (≥3
 * failures → 4× interval, ≥10 → daily) via the generalized due logic in
 * pipeline.ts, so a feed's breakage backs it off without code changes.
 */
export const feedSources = pgTable("feed_sources", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** Adapter id, e.g. "theirstack", "hiringcafe" — keys the FeedAdapter registry. */
  kind: text("kind").notNull(),
  displayName: text("display_name").notNull(),
  enabled: boolean("enabled").notNull().default(true),
  intervalMinutes: integer("interval_minutes").notNull().default(120),
  query: jsonb("query").$type<FeedQuery>().notNull(),
  /** Adapter-private high-water/pagination state; null on first run. */
  cursor: jsonb("cursor").$type<FeedCursor>(),
  lastFetchedAt: timestamp("last_fetched_at", { withTimezone: true }),
  lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
  consecutiveFailures: integer("consecutive_failures").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const settings = pgTable("settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
});

export const LETTER_BLOCK_KINDS = ["template", "section", "project"] as const;

/**
 * Cover-letter content library (post-v1 operator workspace). Each block is
 * pre-written operator copy; slugs double as the enrichment vocabulary —
 * the model selects from these, never writes new letter copy. Template
 * content may carry {{sections}}, {{projects}}, {{company}}, {{role}}
 * tokens for deterministic assembly.
 */
export const letterBlocks = pgTable(
  "letter_blocks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    kind: text("kind", { enum: LETTER_BLOCK_KINDS }).notNull(),
    slug: text("slug").notNull(),
    title: text("title").notNull().default(""),
    content: text("content").notNull().default(""),
    /**
     * When-to-use guidance for the enrichment model ("best for seed-stage,
     * founder audience") — sent with the vocabulary so selection doesn't
     * require re-reading every block's full copy per job.
     */
    guidance: text("guidance").notNull().default(""),
    sortOrder: integer("sort_order").notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex("letter_blocks_kind_slug_unique").on(table.kind, table.slug)],
);

/**
 * The two authors of a per-job letter draft (V5 §3.4). `assembled` = the legacy
 * deterministic block-assembly path; `workspace` = an approved generative chat
 * draft. Text column so adding a value is code-only.
 */
export const LETTER_DRAFT_SOURCES = ["assembled", "workspace"] as const;

/**
 * Per-job cover-letter draft (one per job) — the single attachable-letter slot.
 * Written by EITHER author (§3.4): the legacy block assembler (`assembled`) or
 * an approved Letter Workspace conversation (`workspace`). Precedence is honest
 * last-write-wins with a visible `source` provenance marker; no parallel slot.
 */
export const letterDrafts = pgTable("letter_drafts", {
  id: uuid("id").primaryKey().defaultRandom(),
  jobId: uuid("job_id")
    .notNull()
    .unique()
    .references(() => jobs.id),
  content: text("content").notNull().default(""),
  /** Snapshot of the coverLetterConfig the draft was assembled from. */
  assembledFrom: jsonb("assembled_from"),
  /** Which author last wrote this slot (§3.4). */
  source: text("source", { enum: LETTER_DRAFT_SOURCES }).notNull().default("assembled"),
  /** The workspace conversation an approved draft came from (null for assembled). */
  conversationId: uuid("conversation_id").references(() => letterConversations.id),
  /** Set when a workspace draft is approved & attached. */
  approvedAt: timestamp("approved_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// ---------------------------------------------------------------------------
// Letter Workspace (V5 §3) — the generative, conversational authoring surface.
// Global context library + one conversation per job (the shared web/Slack
// object) + its turns. All additive; text-column "enums", uuid PKs.
// ---------------------------------------------------------------------------

export const LETTER_DOC_KINDS = [
  "resume",
  "cover_letter_example",
  "portfolio",
  "style_guide",
  "other",
] as const;

/**
 * Global context library (§3.1): the user's writing materials, parsed to text
 * on upload. Account-global (single-user-per-deploy), NOT kind-unique (several
 * examples/portfolio pieces allowed). The model only ever needs
 * `extractedText`; original bytes are a re-download convenience kept only under
 * a size gate (§3.1) so Postgres/TOAST growth stays bounded.
 */
export const letterDocuments = pgTable("letter_documents", {
  id: uuid("id").primaryKey().defaultRandom(),
  kind: text("kind", { enum: LETTER_DOC_KINDS }).notNull(),
  name: text("name").notNull(),
  mimeType: text("mime_type").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  extractedText: text("extracted_text").notNull(),
  tokenEstimate: integer("token_estimate").notNull().default(0),
  originalBase64: text("original_base64"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const LETTER_CONVERSATION_STATUSES = ["active", "archived"] as const;

/**
 * One conversation per job (§3.2) — THE elegant core. The web page and the
 * (Phase-2) Slack thread are two windows onto the same row: web looks it up by
 * `jobId`, Slack by `(slackChannelId, slackThreadTs)`. `currentDraft` is the
 * denormalized live letter extracted from the latest letter-bearing turn, so a
 * preview/approve/Slack-render never re-scans messages.
 */
export const letterConversations = pgTable(
  "letter_conversations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Uniqueness is the named `letter_conversations_job_id_unique` index below
    // (one conversation per job) — not a column `.unique()`, which would emit a
    // second constraint of the same name and collide on migration apply.
    jobId: uuid("job_id")
      .notNull()
      .references(() => jobs.id),
    model: text("model").notNull().default("claude-sonnet-5"),
    status: text("status", { enum: LETTER_CONVERSATION_STATUSES }).notNull().default("active"),
    currentDraft: text("current_draft"),
    currentDraftMessageId: uuid("current_draft_message_id"),
    // Slack binding (Phase 2) — created now per the schema so Phase 2 needs no
    // migration; unused by the web workspace.
    slackChannelId: text("slack_channel_id"),
    slackThreadTs: text("slack_thread_ts"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastMessageAt: timestamp("last_message_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("letter_conversations_job_id_unique").on(t.jobId),
    uniqueIndex("letter_conversations_slack_thread_unique").on(
      t.slackChannelId,
      t.slackThreadTs,
    ),
  ],
);

export const LETTER_MESSAGE_ROLES = ["user", "assistant"] as const;
export const LETTER_MESSAGE_SOURCES = ["web", "slack"] as const;

/** The turns (§3.3). `source` is per-MESSAGE metadata, never a fork reason. */
export const letterMessages = pgTable(
  "letter_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => letterConversations.id, { onDelete: "cascade" }),
    role: text("role", { enum: LETTER_MESSAGE_ROLES }).notNull(),
    source: text("source", { enum: LETTER_MESSAGE_SOURCES }).notNull().default("web"),
    content: text("content").notNull(),
    /** True when this assistant turn produced/updated the letter → drove current_draft. */
    producedDraft: boolean("produced_draft").notNull().default(false),
    model: text("model"),
    tokensIn: integer("tokens_in"),
    tokensOut: integer("tokens_out"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("letter_messages_conversation_idx").on(t.conversationId, t.createdAt)],
);

export type LetterDocumentRecord = typeof letterDocuments.$inferSelect;
export type LetterConversationRecord = typeof letterConversations.$inferSelect;
export type LetterMessageRecord = typeof letterMessages.$inferSelect;

export const OPERATOR_FILE_KINDS = ["resume"] as const;

/** Operator-uploaded files (single-operator scale: base64 in Postgres). */
export const operatorFiles = pgTable("operator_files", {
  id: uuid("id").primaryKey().defaultRandom(),
  kind: text("kind", { enum: OPERATOR_FILE_KINDS }).notNull().unique(),
  filename: text("filename").notNull(),
  mimeType: text("mime_type").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  dataBase64: text("data_base64").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type LetterBlockRecord = typeof letterBlocks.$inferSelect;
export type LetterDraftRecord = typeof letterDrafts.$inferSelect;

/**
 * Manually-tracked job applications — a self-contained operator convenience
 * ISOLATED from the pipeline. Rows here are hand-entered (a role the operator
 * is pursuing that the pipeline never surfaced) and appear only on the
 * Intercepts "Funnel" board. No foreign keys, no fingerprint, no company
 * link; NOTHING in the pipeline (poll, feeds, filter, enrich, digest, alert)
 * ever reads or writes this table. Deliberately not part of `jobs`: these
 * carry none of the pipeline invariants (company FK, apply URL, fingerprint,
 * raw payload), so a separate table keeps them provably inert.
 */
export const trackedApplications = pgTable("tracked_applications", {
  id: uuid("id").primaryKey().defaultRandom(),
  title: text("title").notNull(),
  company: text("company").notNull().default(""),
  status: text("status", { enum: TRACK_STATUSES }).notNull().default("saved"),
  description: text("description").notNull().default(""),
  /** Manual ordering within a funnel column (lower = higher); unused for now, reserved. */
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type TrackedApplicationRecord = typeof trackedApplications.$inferSelect;
export type NewTrackedApplicationRecord = typeof trackedApplications.$inferInsert;

export const LLM_USAGE_KINDS = ["classifier", "enrichment", "agent"] as const;

/**
 * Daily LLM usage ledger (§2.5 cost ceilings + cost monitoring). DB-backed
 * so caps survive serverless cold starts; counts increment atomically with
 * a conditional upsert; tokens and estimated cost accumulate at record
 * time using the pricing of the model that actually ran (so the ledger
 * stays correct across model changes). cost is stored in micro-USD.
 */
export const llmUsage = pgTable(
  "llm_usage",
  {
    day: date("day").notNull(), // UTC calendar day
    kind: text("kind", { enum: LLM_USAGE_KINDS }).notNull(),
    count: integer("count").notNull().default(0),
    tokensIn: bigint("tokens_in", { mode: "number" }).notNull().default(0),
    tokensOut: bigint("tokens_out", { mode: "number" }).notNull().default(0),
    costMicroUsd: bigint("cost_micro_usd", { mode: "number" }).notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.day, table.kind] })],
);

export type CompanyRecord = typeof companies.$inferSelect;
export type NewCompanyRecord = typeof companies.$inferInsert;
export type JobRecord = typeof jobs.$inferSelect;
export type NewJobRecord = typeof jobs.$inferInsert;
export type EnrichmentRecord = typeof enrichments.$inferSelect;
export type NotificationRecord = typeof notifications.$inferSelect;
export type PollRunRecord = typeof pollRuns.$inferSelect;
export type FeedSourceRecord = typeof feedSources.$inferSelect;
export type NewFeedSourceRecord = typeof feedSources.$inferInsert;

/**
 * Durable Steerable action ledger. Enum-like values intentionally remain text
 * columns: the vendored ledger contract is the source of the closed sets, so
 * adding a value is a code-only change rather than a Postgres enum migration.
 * Historical policy/disclosure arrays are append-only; mutable columns only
 * attach later facts such as approval, execution, and undo outcomes.
 */
export const steeringInvocations = pgTable("steering_invocations", {
  recordId: text("record_id").primaryKey(),
  sequence: bigint("sequence", { mode: "number" }).notNull(),
  recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull().defaultNow(),
  surfaceRef: text("surface_ref"),
  initiator: jsonb("initiator").notNull(),
  intent: jsonb("intent").notNull(),
  approvalState: text("approval_state").notNull().default("not-required"),
  approvalMetadata: jsonb("approval_metadata").notNull().default({}),
  policyDecisions: jsonb("policy_decisions").notNull().default([]),
  disclosures: jsonb("disclosures").notNull().default([]),
  undoAttempts: jsonb("undo_attempts").notNull().default([]),
  schemaVersion: text("schema_version").notNull().default("steerable-ledger.v0"),
});

export const steeringSteps = pgTable("steering_steps", {
  stepId: text("step_id").primaryKey(),
  invocationId: text("invocation_id")
    .notNull()
    .references(() => steeringInvocations.recordId, { onDelete: "cascade" }),
  stepOrder: integer("step_order").notNull(),
  actionId: text("action_id").notNull(),
  params: jsonb("params").notNull(),
  status: text("status").notNull(),
  writes: jsonb("writes").notNull().default([]),
  undoHandle: jsonb("undo_handle").notNull(),
  result: jsonb("result"),
  error: text("error"),
  observations: jsonb("observations"),
  repairOf: text("repair_of"),
});

export type SteeringInvocationRow = typeof steeringInvocations.$inferSelect;
export type SteeringStepRow = typeof steeringSteps.$inferSelect;
