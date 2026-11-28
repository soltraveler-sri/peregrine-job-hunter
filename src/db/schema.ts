import {
  bigint,
  boolean,
  date,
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
 * Database schema per docs/history/DESIGN.md §4.3.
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
/** A = priority cadence, B = standard coverage, W = watch (slowest cadence, caveats live in notes). */
export const COMPANY_TIERS = ["A", "B", "W"] as const;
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
  // Requisition-level duplicate (2026-09): an earlier job row already carries
  // this company + normalized title inside the merge window, so this row is
  // stored for the record and never enriched, routed, or notified.
  "duplicate",
  // The employer is on the deterministic company blocklist (agencies, staffing
  // firms, content marketplaces). Dropped before any model call.
  "blocked_company",
  // A posting admitted only by a wide-net (trial)
  // title term whose body states direct reports or a fully on-site
  // requirement. Dropped before any model call; counted in the digest footer.
  "ic_prescreen_dropped",
  // The posting passed the title and freshness gates
  // but has no description yet (Workday fetches bodies lazily). Never sent to
  // the model on its title alone; re-queued when a later poll fills the body.
  "awaiting_description",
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
  /**
   * The employer's own website, when known (2026-09-22). A watchlist row whose
   * careers URL is an ATS host ("jobs.lever.co/veeva") otherwise has no domain
   * at all, so a feed posting from veeva.com could never be matched to it by
   * the one identity signal that is not a guess.
   */
  website: text("website"),
  /**
   * What the employer sells, in its own words: the
   * homepage <title> and meta description, plus TheirStack's industry when a
   * feed supplied one. Fetched once and cached; the judge reads it as
   * `company.about`. Before this the judge saw only the watchlist tags and
   * notes, which feed-discovered companies do not have.
   */
  about: text("about"),
  /** When `about` was last attempted, success or not. Never re-fetched inside 90 days. */
  aboutFetchedAt: timestamp("about_fetched_at", { withTimezone: true }),
  /**
   * The user's ownership override: one of the scorer's `ownership` values,
   * from the watchlist CSV's optional `owner` column. When set it replaces the
   * model's reading; null leaves it to the model.
   */
  owner: text("owner"),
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
  workplaceType: text("workplace_type", { enum: WORKPLACE_TYPES }).notNull().default("unknown"),
  locationEligibility: text("location_eligibility", { enum: LOCATION_ELIGIBILITIES })
    .notNull()
    .default("unknown"),
  employmentType: text("employment_type", { enum: EMPLOYMENT_TYPES })
    .notNull()
    .default("unknown"),
  compMin: integer("comp_min"),
  compMax: integer("comp_max"),
  compCurrency: text("comp_currency"),
  /**
   * The unit the posted pay is quoted in: hour, day, week, month or year.
   * Without it the model
   * guessed whether "$35-40" was hourly or annual.
   */
  compPeriod: text("comp_period"),
  descriptionHtml: text("description_html").notNull().default(""),
  applyUrl: text("apply_url").notNull(),
  postedAt: timestamp("posted_at", { withTimezone: true }),
  /**
   * "day" when the source gave a bare calendar date (TheirStack's
   * `date_posted`), so `posted_at` is that day's midnight and the real time is
   * unknown within the following 24 hours. Null or "exact" means the timestamp
   * is real. Read by the freshness gate, which otherwise charges a posting up
   * to a full day of phantom age.
   */
  postedAtPrecision: text("posted_at_precision", { enum: ["day", "exact", "unknown"] }),
  firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
  closedAt: timestamp("closed_at", { withTimezone: true }),
  normalizationMethod: text("normalization_method", { enum: NORMALIZATION_METHODS }),
  normalizationConfidence: real("normalization_confidence"),
  normalizationRule: text("normalization_rule"),
  // Rules-filter result (§7, written by the pipeline; null until processed).
  filterOutcome: text("filter_outcome", { enum: FILTER_OUTCOMES }),
  filterFlags: jsonb("filter_flags").$type<string[]>().notNull().default([]),
  /**
   * Requisition identity (2026-09): normalized company plus normalized title
   * with parenthetical locations stripped. The fingerprint keys on the apply
   * URL, which makes one requisition listed under four LinkedIn URLs into four
   * job rows, each independently scored and sent. This is the coarser key that
   * collapses them. Indexed with first_seen_at for the merge-window lookup.
   */
  reqKey: text("req_key"),
  /** The row this one duplicates, when filter_outcome is "duplicate". */
  duplicateOfJobId: uuid("duplicate_of_job_id"),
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
  /**
   * The score the model emitted before the deterministic gate ceiling was
   * applied (2026-09). Kept alongside the final score so calibration drift
   * between the payload and the policy stays measurable, and so a capped
   * posting can explain itself.
   */
  modelScore: integer("model_score"),
  /** The chosen track id, or "none" when the posting fits no track. Null when unscored. */
  track: text("track"),
  /**
   * The full gate verdict: the model's typed findings, the dealbreakers that
   * applied, every ceiling and adjustment that fired, the pay reading and the
   * generated gate summary. This is the audit trail for a score.
   */
  verdict: jsonb("verdict").$type<Record<string, unknown>>(),
  rationale: text("rationale"),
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
  },
  (table) => [
    // Structural guarantee against duplicate alerts (§4.3).
    uniqueIndex("notifications_job_id_type_unique").on(table.jobId, table.type),
  ],
);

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
