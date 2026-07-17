import { and, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import {
  companies,
  jobs,
  pollRuns,
  type CompanyRecord,
  type JobRecord,
  type PollRunRecord,
} from "@/db/schema";
import { ensureAdaptersRegistered, getAdapter } from "@/adapters/index";
import { AdapterHttpError, PollBudgetExceededError } from "@/adapters/http";
import {
  canonicalJobPostingDraftSchema,
  type FilterPolicy,
  type FreshnessPolicy,
} from "./types";
import type { RouteFreshness } from "./routing";
import { classifyJobFreshness, HOUR_MS } from "./freshness";
import { runBackfill } from "./backfill";
import { runFeeds } from "./feeds";
import { fingerprintDraft } from "./fingerprint";
import {
  TIER_INTERVAL_MINUTES,
  BACKOFF_MULTIPLIER,
  BACKOFF_FAILURES,
  FLAGGED_FAILURES,
  effectiveInterval,
  isDueAt,
  effectiveIntervalMinutes,
  isDue,
} from "./cadence";
import { normalizeJob, type ClassifyFn } from "./normalize";
import { applyFilter, titlePrescreen } from "./filter";
import { getFilterPolicy, getFreshnessPolicy, getSeniorityPolicy } from "./settings";
import { pLimit } from "./concurrency";

/**
 * Poll orchestrator (DESIGN.md §8). Provider-blind; per-company error
 * isolation (§2.4); bounded concurrency (§2.7); duration-budget aware
 * (§2.6). Kept HTTP-free so the smoke loop and scripts/replay.ts can invoke
 * stages directly.
 */

export const CONCURRENCY = 8;
/** A run already in progress younger than this blocks a new one. */
export const OVERLAP_GUARD_MS = 5 * 60 * 1000;

/**
 * A Vercel function cannot outlive its maxDuration (the poll route caps at
 * 300s). An unfinished poll_runs row older than this was therefore killed
 * mid-run — a function timeout, OOM, or a redeploy — before runPoll's `finally`
 * could stamp finishedAt. Such rows are orphans: they linger with
 * finishedAt=null forever, tripping the daily check's "never finished" guard
 * and (until they age past OVERLAP_GUARD_MS) the overlap guard. This threshold
 * sits ABOVE maxDuration (so the reaper can never race a genuinely-live run)
 * yet BELOW both the 10-min cron interval and the daily check's 15-min
 * unfinished window (so the next tick sweeps an orphan before it is ever
 * counted as degraded).
 */
export const STALE_RUN_MS = 8 * 60 * 1000;

// Cadence + backoff primitives live in ./cadence (shared with the feed
// orchestrator, DESIGN-V2 §4.2). Re-exported so existing importers of
// "@/core/pipeline" (daily-check, health, tests) keep resolving unchanged.
export {
  TIER_INTERVAL_MINUTES,
  BACKOFF_MULTIPLIER,
  BACKOFF_FAILURES,
  FLAGGED_FAILURES,
  effectiveInterval,
  isDueAt,
  effectiveIntervalMinutes,
  isDue,
};

// ---------------------------------------------------------------------------
// Due selection
// ---------------------------------------------------------------------------

export async function selectDueCompanies(now: Date): Promise<CompanyRecord[]> {
  const db = getDb();
  const active = await db
    .select()
    .from(companies)
    .where(eq(companies.status, "active"))
    .orderBy(sql`${companies.lastPolledAt} asc nulls first`);
  return active.filter((company) => isDue(company, now));
}

// ---------------------------------------------------------------------------
// Per-company poll
// ---------------------------------------------------------------------------

export interface CompanyPollResult {
  companyId: string;
  companyName: string;
  jobsSeen: number;
  jobsNew: number;
  jobsClosed: number;
  newJobs: JobRecord[];
  warnings: string[];
  error?: string;
}

export async function pollCompany(
  company: CompanyRecord,
  deadlineMs?: number,
): Promise<CompanyPollResult> {
  const db = getDb();
  const result: CompanyPollResult = {
    companyId: company.id,
    companyName: company.name,
    jobsSeen: 0,
    jobsNew: 0,
    jobsClosed: 0,
    newJobs: [],
    warnings: [],
  };

  const adapter = getAdapter(company.atsType);
  if (!adapter) {
    result.error = `no adapter for atsType=${company.atsType}`;
    return result;
  }

  const rawPostings = await adapter.fetchPostings(company, deadlineMs); // throws → caller catches
  result.jobsSeen = rawPostings.length;

  // Normalize every posting; one malformed posting never sinks the board.
  // Deduped by fingerprint — a duplicate inside one batch would make
  // Postgres reject the whole ON CONFLICT insert.
  const drafts: Array<{
    fingerprint: string;
    draft: ReturnType<typeof canonicalJobPostingDraftSchema.parse>;
  }> = [];
  const fingerprintsInBatch = new Set<string>();
  for (const raw of rawPostings) {
    try {
      const draft = canonicalJobPostingDraftSchema.parse(adapter.normalize(raw, company));
      const fingerprint = fingerprintDraft(draft);
      if (fingerprintsInBatch.has(fingerprint)) continue;
      fingerprintsInBatch.add(fingerprint);
      drafts.push({ fingerprint, draft });
    } catch (error) {
      result.warnings.push(
        `posting skipped: ${error instanceof Error ? error.message.slice(0, 160) : error}`,
      );
    }
  }

  // Upsert by fingerprint (ON CONFLICT DO NOTHING), collect genuinely-new
  // rows. Batched in chunks — boards run to hundreds of postings and the
  // HTTP driver pays per round trip (greenhouse raw payloads are large, so
  // chunks stay modest).
  const seenFingerprints = drafts.map((d) => d.fingerprint);
  const CHUNK = 40;
  for (let i = 0; i < drafts.length; i += CHUNK) {
    const chunk = drafts.slice(i, i + CHUNK);
    if (chunk.length === 0) continue;
    const inserted = await db
      .insert(jobs)
      .values(
        chunk.map(({ fingerprint, draft }) => ({
          fingerprint,
          companyId: company.id,
          source: draft.source,
          title: draft.title,
          locations: draft.locations,
          workplaceType: draft.workplaceType,
          employmentType: draft.employmentType,
          compMin: draft.compMin,
          compMax: draft.compMax,
          compCurrency: draft.compCurrency,
          descriptionHtml: draft.descriptionHtml,
          applyUrl: draft.applyUrl,
          postedAt: draft.postedAt ? new Date(draft.postedAt) : null,
          raw: draft.raw,
        })),
      )
      .onConflictDoNothing({ target: jobs.fingerprint })
      .returning();
    result.newJobs.push(...inserted);
    result.jobsNew += inserted.length;
  }

  // Closed-job detection: open fingerprints for this company absent from
  // this successful fetch → closedAt = now (§8). A job that reappears is
  // reopened (closedAt cleared) — boards do unpublish/republish.
  if (seenFingerprints.length > 0) {
    const closed = await db
      .update(jobs)
      .set({ closedAt: new Date() })
      .where(
        and(
          eq(jobs.companyId, company.id),
          isNull(jobs.closedAt),
          notInArray(jobs.fingerprint, seenFingerprints),
        ),
      )
      .returning({ id: jobs.id });
    result.jobsClosed = closed.length;

    await db
      .update(jobs)
      .set({ closedAt: null })
      .where(
        and(
          eq(jobs.companyId, company.id),
          inArray(jobs.fingerprint, seenFingerprints),
          sql`${jobs.closedAt} is not null`,
        ),
      );
  }

  return result;
}

// ---------------------------------------------------------------------------
// New-job processing: normalization → rules filter → enrichment hook
// ---------------------------------------------------------------------------

/**
 * Enrichment call site. Receives jobs whose filterOutcome is "passed" along
 * with their freshly-computed eligibility and filter flags; persists an
 * enrichments row and the route, leaves status "new" (alerting is PR-5).
 * The default no-op keeps the pipeline runnable without a profile.
 */
export interface EnrichmentContext {
  job: JobRecord;
  locationEligibility: JobRecord["locationEligibility"];
  flags: string[];
  /**
   * Instant-freshness gate (DESIGN-V2 §5.5–5.6): a high score on a posting
   * older than `maxInstantAgeMs` routes to digest instead of instant. Set on
   * both the live path and backfill — keyed off the posting's effective time,
   * never the ingest clock alone (the old "fresh by construction" assumption
   * was false on a company's first poll).
   */
  freshness?: RouteFreshness;
}
export type EnrichmentHook = (ctx: EnrichmentContext) => Promise<{ llmCalled: boolean }>;
const noopEnrichment: EnrichmentHook = async () => ({ llmCalled: false });

export interface ProcessNewJobOptions {
  policy: FilterPolicy;
  freshnessPolicy: FreshnessPolicy;
  classify: ClassifyFn | undefined;
  enrich: EnrichmentHook;
  now: Date;
  /**
   * True on the company's first successful poll (no prior lastSuccessAt). On a
   * baseline poll firstSeenAt is "now" for the whole back-catalog, so a posting
   * with no source `postedAt` reads as unknown-age → stale (§5.6). Feed jobs
   * are never baseline (their query is age-bounded and carries postedAt).
   */
  isBaselinePoll: boolean;
}

/**
 * Policy variant for watchlist-target companies: an unlisted-US-state onsite
 * role (default `otherUs` → ineligible) becomes `soft` so it passes the filter
 * and can be escalated when it's a genuine PM role with a sub-5-year bar. US-only
 * is preserved — `nonUs` and per-state settings are unchanged.
 */
function watchlistTargetPolicy(policy: FilterPolicy): FilterPolicy {
  if (policy.location.otherUs !== "ineligible") return policy;
  return { ...policy, location: { ...policy.location, otherUs: "soft" } };
}

export async function processNewJob(
  job: JobRecord,
  opts: ProcessNewJobOptions,
): Promise<{ outcome: string; classifierUsed: boolean; enrichmentCalled: boolean }> {
  const { policy, freshnessPolicy, classify, enrich, now, isBaselinePoll } = opts;
  const db = getDb();

  // Deterministic title gate BEFORE normalization (DESIGN.md §7): a job rejected
  // on title can never pass, regardless of location, so we skip the location
  // classifier entirely. This is the dominant classifier-cost saver — in prod
  // ~97% of classifier calls were spent on jobs that then failed on title.
  const titleReject = titlePrescreen(job.title, policy);
  if (titleReject) {
    await db
      .update(jobs)
      .set({ filterOutcome: titleReject, filterFlags: [] })
      .where(eq(jobs.id, job.id));
    return { outcome: titleReject, classifierUsed: false, enrichmentCalled: false };
  }

  // Deterministic freshness gate, also BEFORE the classifier and enrichment
  // (DESIGN-V2 §5.6). A posting older than the ingest ceiling — or of unknown
  // age on a baseline poll — is marked `stale` and goes no further: no
  // classifier call, no enrichment call, no notification. This is what makes
  // the system spend its finite caps only on genuinely-new postings and what
  // stops a newly-onboarded board's months-old back-catalog from flooding the
  // alerts on its first poll.
  const { effectiveAt, verdict } = classifyJobFreshness(
    { postedAt: job.postedAt, firstSeenAt: job.firstSeenAt },
    now,
    freshnessPolicy,
    { isBaselinePoll },
  );
  if (verdict === "stale") {
    await db
      .update(jobs)
      .set({ filterOutcome: "stale", filterFlags: [] })
      .where(eq(jobs.id, job.id));
    return { outcome: "stale", classifierUsed: false, enrichmentCalled: false };
  }

  // Watchlist-target companies are operator-chosen, so an ONSITE US role at one
  // — which would otherwise map to `otherUs` → ineligible → dropped in an
  // unlisted state — is still worth surfacing (it can then reach enrichment and
  // the PM escalation rule). Non-US stays blocked: `nonUs` and the title guard
  // are untouched. Only applies when the company's origin is 'watchlist'.
  const [companyRow] = await db
    .select({ origin: companies.origin })
    .from(companies)
    .where(eq(companies.id, job.companyId))
    .limit(1);
  const effectivePolicy =
    companyRow?.origin === "watchlist" ? watchlistTargetPolicy(policy) : policy;

  const normalization = await normalizeJob(
    {
      title: job.title,
      locations: job.locations,
      descriptionHtml: job.descriptionHtml,
      workplaceType: job.workplaceType,
    },
    effectivePolicy,
    classify,
  );

  const filter = applyFilter(
    {
      title: job.title,
      employmentType: job.employmentType,
      locationEligibility: normalization.locationEligibility,
    },
    effectivePolicy,
  );

  await db
    .update(jobs)
    .set({
      workplaceType: normalization.workplaceType,
      locationEligibility: normalization.locationEligibility,
      normalizationMethod: normalization.method,
      normalizationConfidence: normalization.confidence,
      normalizationRule: normalization.rule,
      filterOutcome: filter.outcome,
      filterFlags: filter.flags,
    })
    .where(eq(jobs.id, job.id));

  let enrichmentCalled = false;
  if (filter.outcome === "passed") {
    const enriched = await enrich({
      job,
      locationEligibility: normalization.locationEligibility,
      flags: filter.flags,
      // effectiveAt is non-null whenever verdict !== "stale". Pass the instant
      // ceiling so an "aging" posting (within the ingest window but past the
      // instant window) is scored but can only ever route to digest (§5.6).
      freshness: {
        effectiveAt: effectiveAt as Date,
        now,
        maxInstantAgeMs: freshnessPolicy.instantMaxAgeHours * HOUR_MS,
      },
    });
    enrichmentCalled = enriched.llmCalled;
  }

  return {
    outcome: filter.outcome,
    classifierUsed: normalization.classifierUsed,
    enrichmentCalled,
  };
}

// ---------------------------------------------------------------------------
// Run orchestration
// ---------------------------------------------------------------------------

export interface PollRunSummary {
  runId: string | null;
  skipped: "in_progress" | null;
  companiesDue: number;
  companiesPolled: number;
  jobsSeen: number;
  jobsNew: number;
  jobsClosed: number;
  llmCallsClassifier: number;
  llmCallsEnrichment: number;
  feedsDue: number;
  feedsPolled: number;
  jobsSeenFeed: number;
  jobsNewFeed: number;
  backfilledEnrichments: number;
  backfilledClassifications: number;
  errors: Array<{ companyId: string; message: string }>;
  outOfBudget: boolean;
}

export interface RunPollOptions {
  /** Wall-clock budget; companies not started in time wait for the next tick. */
  timeBudgetMs?: number;
  classify?: ClassifyFn;
  enrich?: EnrichmentHook;
  now?: Date;
}

/**
 * A definitive "this board no longer exists" signal: HTTP 404/410 from the
 * ATS. Distinct from transient failures (timeouts, 5xx, 429, parse errors),
 * which must keep retrying. Used to decide when a persistently-failing company
 * is a dead board to retire rather than an outage to wait out.
 */
export function isBoardGoneError(error: unknown): boolean {
  return error instanceof AdapterHttpError && (error.status === 404 || error.status === 410);
}

/** Append the auto-pause reason to a company's notes, preserving any existing text. */
function boardGoneNote(message: string, at: Date, existing: string | null): string {
  const line = `[auto-paused ${at.toISOString().slice(0, 10)}] board unreachable (${message.slice(
    0,
    80,
  )}) for ${FLAGGED_FAILURES}+ consecutive polls — re-resolve the careers URL or remove.`;
  return existing ? `${existing}\n${line}` : line;
}

export interface PollPersistContext {
  policy: FilterPolicy;
  freshnessPolicy: FreshnessPolicy;
  classify?: ClassifyFn;
  enrich: EnrichmentHook;
  now: Date;
  /** Absolute epoch ms after which a heavy adapter should yield (see fetchPostings). */
  deadlineMs?: number;
}

export interface PollPersistResult {
  /** A successful poll happened (mirrors the old summary.companiesPolled bump). */
  polled: boolean;
  jobsSeen: number;
  jobsNew: number;
  jobsClosed: number;
  llmCallsClassifier: number;
  llmCallsEnrichment: number;
  /** Present on failure; the orchestrator collects these into the run summary. */
  error?: { companyId: string; message: string };
  /** True when a dead board was retired to status=paused this poll. */
  retired?: boolean;
}

/**
 * Poll one company, process its new jobs, and persist the outcome — the unit of
 * work the orchestrator fans out over, extracted so scripts and tests can drive
 * a single company through the exact production path.
 *
 * On success: lastSuccessAt advances and consecutiveFailures resets to 0.
 * On failure: consecutiveFailures increments. If the failure is a definitive
 * "board gone" (404/410) AND the company has now reached the flagged threshold,
 * it is retired to status=paused with a note instead of retrying a dead URL
 * forever — that is the difference between "degraded, still hunting" (transient)
 * and "needs operator re-resolution" (structural).
 */
export async function pollAndPersist(
  company: CompanyRecord,
  ctx: PollPersistContext,
): Promise<PollPersistResult> {
  const db = getDb();
  const polledAt = new Date();
  // First successful poll of this company → baseline. firstSeenAt is "now" for
  // its entire back-catalog, so missing-postedAt jobs read as unknown-age and
  // are grounded silently rather than flooding (§5.6).
  const isBaselinePoll = company.lastSuccessAt === null;
  try {
    const result = await pollCompany(company, ctx.deadlineMs);
    if (result.error) throw new Error(result.error);

    let llmCallsClassifier = 0;
    let llmCallsEnrichment = 0;
    for (const job of result.newJobs) {
      const processed = await processNewJob(job, {
        policy: ctx.policy,
        freshnessPolicy: ctx.freshnessPolicy,
        classify: ctx.classify,
        enrich: ctx.enrich,
        now: ctx.now,
        isBaselinePoll,
      });
      if (processed.classifierUsed) llmCallsClassifier += 1;
      if (processed.enrichmentCalled) llmCallsEnrichment += 1;
    }

    await db
      .update(companies)
      .set({ lastPolledAt: polledAt, lastSuccessAt: polledAt, consecutiveFailures: 0 })
      .where(eq(companies.id, company.id));

    console.log(
      JSON.stringify({
        at: "pollCompany",
        company: company.name,
        seen: result.jobsSeen,
        new: result.jobsNew,
        closed: result.jobsClosed,
        warnings: result.warnings.length,
      }),
    );

    return {
      polled: true,
      jobsSeen: result.jobsSeen,
      jobsNew: result.jobsNew,
      jobsClosed: result.jobsClosed,
      llmCallsClassifier,
      llmCallsEnrichment,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Budget yield (not a failure): the adapter ran out of the poll's wall-clock
    // budget mid-fetch and bailed to avoid the 300s kill. Leave the company row
    // UNTOUCHED — not advancing lastPolledAt keeps it most-stale, so it sorts to
    // the front next tick and gets an early, full-budget slot to complete. No
    // failure counter, no closed-job detection (pollCompany threw before it), no
    // run-summary error (this isn't an outage).
    if (error instanceof PollBudgetExceededError) {
      console.warn(
        JSON.stringify({ at: "pollCompany", company: company.name, budgetYield: true }),
      );
      return {
        polled: false,
        jobsSeen: 0,
        jobsNew: 0,
        jobsClosed: 0,
        llmCallsClassifier: 0,
        llmCallsEnrichment: 0,
      };
    }
    // Retire a board only once we are confident it is structurally gone: a
    // definitive 404/410, sustained past the flagged threshold, on a company
    // still in active rotation (so a re-poll of an already-paused row is inert).
    const retire =
      company.status === "active" &&
      isBoardGoneError(error) &&
      company.consecutiveFailures + 1 >= FLAGGED_FAILURES;
    await db
      .update(companies)
      .set({
        lastPolledAt: polledAt,
        consecutiveFailures: sql`${companies.consecutiveFailures} + 1`,
        ...(retire
          ? {
              status: "paused" as const,
              notes: boardGoneNote(message, polledAt, company.notes),
            }
          : {}),
      })
      .where(eq(companies.id, company.id));
    console.error(
      JSON.stringify({
        at: "pollCompany",
        company: company.name,
        error: message.slice(0, 300),
        ...(retire ? { retired: "board_gone" } : {}),
      }),
    );
    return {
      polled: false,
      jobsSeen: 0,
      jobsNew: 0,
      jobsClosed: 0,
      llmCallsClassifier: 0,
      llmCallsEnrichment: 0,
      error: { companyId: company.id, message: message.slice(0, 300) },
      retired: retire,
    };
  }
}

/**
 * Finalize poll_runs rows that were killed mid-run before runPoll could stamp
 * finishedAt (function timeout, OOM, redeploy — none of which let a `finally`
 * run). Without this, an orphaned row keeps finishedAt=null forever and trips
 * the daily check's "never finished" guard on every heartbeat. Stamps
 * finishedAt and records a marker error so the failure stays visible on the Ops
 * page (and shows as an anomalously long run) instead of vanishing. Safe: the
 * STALE_RUN_MS cutoff is above maxDuration, so a live run is never reaped.
 * Returns how many rows were swept. Runs at the top of every poll tick and
 * before the daily heartbeat's check.
 */
export async function reapStaleRuns(now = new Date()): Promise<number> {
  const db = getDb();
  const cutoff = new Date(now.getTime() - STALE_RUN_MS);
  const reaped = await db
    .update(pollRuns)
    .set({
      finishedAt: now,
      errors: [
        {
          companyId: "poll-run",
          message: `run never finished — killed mid-run (timeout/OOM/redeploy) before finalize; reaped`,
        },
      ],
    })
    .where(
      and(isNull(pollRuns.finishedAt), sql`${pollRuns.startedAt} < ${cutoff.toISOString()}`),
    )
    .returning({ id: pollRuns.id });
  if (reaped.length > 0) {
    console.warn(JSON.stringify({ at: "reapStaleRuns", reaped: reaped.length }));
  }
  return reaped.length;
}

export async function runPoll(options: RunPollOptions = {}): Promise<PollRunSummary> {
  ensureAdaptersRegistered();
  const db = getDb();
  const now = options.now ?? new Date();

  // Sweep any orphaned rows from a previously killed run BEFORE the overlap
  // guard, so a run that died mid-flight can neither be mistaken for "in
  // progress" nor keep the daily check degraded.
  await reapStaleRuns(now);

  const timeBudgetMs = options.timeBudgetMs ?? 250_000; // margin under maxDuration 300
  const startedMs = Date.now();
  const enrich = options.enrich ?? noopEnrichment;

  const summary: PollRunSummary = {
    runId: null,
    skipped: null,
    companiesDue: 0,
    companiesPolled: 0,
    jobsSeen: 0,
    jobsNew: 0,
    jobsClosed: 0,
    llmCallsClassifier: 0,
    llmCallsEnrichment: 0,
    feedsDue: 0,
    feedsPolled: 0,
    jobsSeenFeed: 0,
    jobsNewFeed: 0,
    backfilledEnrichments: 0,
    backfilledClassifications: 0,
    errors: [],
    outOfBudget: false,
  };

  // Overlap guard (§ guardrails): an unfinished run younger than the guard
  // window means another invocation is live — exit cleanly.
  const inProgress = await db
    .select({ id: pollRuns.id })
    .from(pollRuns)
    .where(
      and(
        isNull(pollRuns.finishedAt),
        sql`${pollRuns.startedAt} > ${new Date(now.getTime() - OVERLAP_GUARD_MS).toISOString()}`,
      ),
    )
    .limit(1);
  if (inProgress.length > 0) {
    summary.skipped = "in_progress";
    return summary;
  }

  const due = await selectDueCompanies(now);
  summary.companiesDue = due.length;

  const [run] = await db
    .insert(pollRuns)
    .values({ startedAt: now, companiesDue: due.length })
    .returning();
  summary.runId = run.id;

  // Everything from here is wrapped so the poll_runs row is ALWAYS finalized —
  // even if a stage throws (e.g. a settings read or a transient DB error).
  // Without this a thrown run orphans its row (finishedAt=null) forever and
  // trips the daily check. A hard kill (timeout/OOM) skips `finally` entirely;
  // reapStaleRuns (above) is the backstop for that case.
  try {
    const [policy, freshnessPolicy, seniorityPolicy] = await Promise.all([
      getFilterPolicy(),
      getFreshnessPolicy(),
      getSeniorityPolicy(),
    ]);
    const limit = pLimit(CONCURRENCY);

    // Companies are already in lastPolledAt order (oldest first): under budget
    // pressure the most-stale companies go first and the rest wait (§8).
    const tasks = due.map((company) =>
      limit(async () => {
        if (Date.now() - startedMs > timeBudgetMs) {
          summary.outOfBudget = true;
          return;
        }
        const result = await pollAndPersist(company, {
          policy,
          freshnessPolicy,
          classify: options.classify,
          enrich,
          now,
          // Yield the heaviest boards before the run's wall-clock budget is
          // spent, so no single adapter can run the function to its 300s kill.
          deadlineMs: startedMs + timeBudgetMs,
        });
        if (result.polled) summary.companiesPolled += 1;
        summary.jobsSeen += result.jobsSeen;
        summary.jobsNew += result.jobsNew;
        summary.jobsClosed += result.jobsClosed;
        summary.llmCallsClassifier += result.llmCallsClassifier;
        summary.llmCallsEnrichment += result.llmCallsEnrichment;
        if (result.error) summary.errors.push(result.error);
      }),
    );
    await Promise.all(tasks);

    // Feeds phase (DESIGN-V2 §5.1): after boards (the watchlist keeps priority),
    // before backfill. Budget-aware — due feeds skip to the next tick if the
    // boards phase consumed the time budget. Per-source isolation lives inside
    // runFeeds; new feed jobs flow through the IDENTICAL processNewJob path as
    // board jobs (§3: no feed-specific logic past ingestion).
    try {
      const feeds = await runFeeds({
        policy,
        seniorityPolicy,
        now,
        deadlineMs: startedMs + timeBudgetMs,
      });
      summary.feedsDue = feeds.feedsDue;
      summary.feedsPolled = feeds.feedsPolled;
      summary.jobsSeenFeed = feeds.jobsSeenFeed;
      summary.jobsNewFeed = feeds.jobsNewFeed;
      summary.errors.push(...feeds.errors);
      for (const job of feeds.newJobs) {
        // Feed jobs are never a baseline poll: the feed query is age-bounded
        // (maxAgeDays) and postings carry a source postedAt, so the freshness
        // gate judges them on real posting age like any live board job.
        const processed = await processNewJob(job, {
          policy,
          freshnessPolicy,
          classify: options.classify,
          enrich,
          now,
          isBaselinePoll: false,
        });
        if (processed.classifierUsed) summary.llmCallsClassifier += 1;
        if (processed.enrichmentCalled) summary.llmCallsEnrichment += 1;
      }
    } catch (error) {
      console.error(
        `feeds phase failed (non-fatal): ${error instanceof Error ? error.message : error}`,
      );
    }

    // Backfill phase (DESIGN-V2 §6): spend leftover cap headroom on the
    // unscored/unknown backlog with whatever wall-clock budget remains (boards
    // keep priority). Passing the ORIGINAL options.enrich/classify (not the
    // no-op fallback) means a missing profile / classifier cleanly disables the
    // corresponding pass instead of looping. Failures never fail the run.
    if (Date.now() - startedMs < timeBudgetMs) {
      try {
        const backfilled = await runBackfill({
          policy,
          freshnessPolicy,
          enrich: options.enrich,
          classify: options.classify,
          now,
          deadlineMs: startedMs + timeBudgetMs,
        });
        summary.backfilledEnrichments = backfilled.enrichments;
        summary.backfilledClassifications = backfilled.classifications;
      } catch (error) {
        console.error(
          `backfill phase failed (non-fatal): ${error instanceof Error ? error.message : error}`,
        );
      }
    } else {
      summary.outOfBudget = true;
    }
  } catch (error) {
    // A stage threw out of the orchestrator. Record it on the run so the row is
    // finalized as a visible failure (not a silent orphan), then rethrow so the
    // cron surfaces a 500 in Vercel's logs.
    const message = error instanceof Error ? error.message : String(error);
    summary.errors.push({
      companyId: "poll-run",
      message: `run aborted: ${message.slice(0, 280)}`,
    });
    throw error;
  } finally {
    // Always stamp finishedAt with whatever counters accumulated. If this write
    // itself fails (e.g. the DB is the outage), the row stays unfinished and
    // reapStaleRuns sweeps it on a later tick — so we swallow here rather than
    // mask the original error.
    try {
      await db
        .update(pollRuns)
        .set({
          finishedAt: new Date(),
          companiesPolled: summary.companiesPolled,
          jobsSeen: summary.jobsSeen,
          jobsNew: summary.jobsNew,
          errors: summary.errors,
          llmCallsClassifier: summary.llmCallsClassifier,
          llmCallsEnrichment: summary.llmCallsEnrichment,
          feedsDue: summary.feedsDue,
          feedsPolled: summary.feedsPolled,
          jobsSeenFeed: summary.jobsSeenFeed,
          jobsNewFeed: summary.jobsNewFeed,
          backfilledEnrichments: summary.backfilledEnrichments,
          backfilledClassifications: summary.backfilledClassifications,
        })
        .where(eq(pollRuns.id, run.id));
    } catch (finalizeError) {
      console.error(
        `poll run finalize failed (row will be reaped): ${
          finalizeError instanceof Error ? finalizeError.message : finalizeError
        }`,
      );
    }
  }

  return summary;
}

// ---------------------------------------------------------------------------
// Health support (§12)
// ---------------------------------------------------------------------------

export interface PollHealth {
  lastPollAgeMinutes: number | null;
  lastRunErrorRate: number | null;
  lastRunErrors: number;
}

export async function getPollHealth(now = new Date()): Promise<PollHealth> {
  const db = getDb();
  const lastFinished: PollRunRecord[] = await db
    .select()
    .from(pollRuns)
    .where(sql`${pollRuns.finishedAt} is not null`)
    .orderBy(sql`${pollRuns.finishedAt} desc`)
    .limit(1);

  if (lastFinished.length === 0) {
    return { lastPollAgeMinutes: null, lastRunErrorRate: null, lastRunErrors: 0 };
  }
  const run = lastFinished[0];
  const ageMinutes = (now.getTime() - run.finishedAt!.getTime()) / 60_000;
  const attempted = run.companiesPolled + run.errors.length;
  return {
    lastPollAgeMinutes: Math.round(ageMinutes * 10) / 10,
    lastRunErrorRate: attempted > 0 ? run.errors.length / attempted : 0,
    lastRunErrors: run.errors.length,
  };
}
