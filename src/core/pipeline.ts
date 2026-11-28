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
import type { FetchHints } from "@/adapters/types";
import {
  canonicalJobPostingDraftSchema,
  type FilterPolicy,
  type FreshnessPolicy,
} from "./types";
import type { RouteFreshness } from "./routing";
import { classifyJobFreshness, HOUR_MS } from "./freshness";
import { runBackfill } from "./backfill";
import { runFeeds } from "./feeds";
import { workdaySearchTerms } from "./targeting";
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
import { applyFilter, titleMayPass, titlePrescreen } from "./filter";
import { blockedCompanyReason, normalizeReqTitle, requisitionKey, type CompanyBlocklist } from "./identity";
import { detectEmploymentTerms } from "./employment-terms";
import { isEmployerBoardUrl } from "./apply-url";
import {
  getCompanyBlocklist,
  getDedupeWindowDays,
  getFilterPolicy,
  getFreshnessPolicy,
  getSeniorityPolicy,
} from "./settings";
import { pLimit } from "./concurrency";
import { BODY_HOLD_HOURS, bodyRule, hasDescriptionText, LAZY_DESCRIPTION_ADAPTERS } from "./body-rule";

export { BODY_HOLD_HOURS, bodyRule, hasDescriptionText, LAZY_DESCRIPTION_ADAPTERS };
export type { BodyRule } from "./body-rule";

/**
 * Poll orchestrator (docs/history/DESIGN.md §8). Provider-blind; per-company error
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
  /** Stored rows that received a body this poll. */
  descriptionsBackfilled: number;
  warnings: string[];
  error?: string;
}


export async function pollCompany(
  company: CompanyRecord,
  deadlineMs?: number,
  options: { policy?: FilterPolicy } = {},
): Promise<CompanyPollResult> {
  const db = getDb();
  const result: CompanyPollResult = {
    companyId: company.id,
    companyName: company.name,
    jobsSeen: 0,
    jobsNew: 0,
    jobsClosed: 0,
    newJobs: [],
    descriptionsBackfilled: 0,
    warnings: [],
  };

  const adapter = getAdapter(company.atsType);
  if (!adapter) {
    result.error = `no adapter for atsType=${company.atsType}`;
    return result;
  }

  // A lazy-description board is told which
  // titles could pass and which stored rows still lack a body, so its capped
  // detail calls go where a posting would otherwise reach the judge empty.
  let hints: FetchHints | undefined;
  if (LAZY_DESCRIPTION_ADAPTERS.has(adapter.id)) {
    const stored = await db
      .select({
        applyUrl: jobs.applyUrl,
        hasDescription: sql<boolean>`${jobs.descriptionHtml} <> ''`,
        firstSeenAt: jobs.firstSeenAt,
      })
      .from(jobs)
      .where(and(eq(jobs.companyId, company.id), isNull(jobs.closedAt)));
    hints = {
      wantsDetail: options.policy ? (title) => titleMayPass(title, options.policy!) : undefined,
      searchTerms: options.policy ? workdaySearchTerms(options.policy) : undefined,
      stored: new Map(
        stored.map((row) => [row.applyUrl, { hasDescription: row.hasDescription, firstSeenAt: row.firstSeenAt.getTime() }]),
      ),
    };
  }

  const rawPostings = await adapter.fetchPostings(company, deadlineMs, hints); // throws → caller catches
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
          compPeriod: draft.compPeriod ?? null,
          descriptionHtml: draft.descriptionHtml,
          applyUrl: draft.applyUrl,
          postedAt: draft.postedAt ? new Date(draft.postedAt) : null,
          postedAtPrecision: draft.postedAtPrecision ?? null,
          raw: draft.raw,
        })),
      )
      .onConflictDoNothing({ target: jobs.fingerprint })
      .returning();
    result.newJobs.push(...inserted);
    result.jobsNew += inserted.length;
  }

  // A body that arrived for a row stored without one is written
  // onto it (inserts never update). A row held as `awaiting_description` is
  // re-queued; one already scored on its title alone keeps its score until
  // the one-time re-score (scripts/rescore-empty-descriptions-2026-09-25.ts).
  const insertedFingerprints = new Set(result.newJobs.map((job) => job.fingerprint));
  const described = drafts.filter(
    ({ fingerprint, draft }) => !insertedFingerprints.has(fingerprint) && draft.descriptionHtml.trim() !== "",
  );
  if (described.length > 0) {
    const empty = await db
      .select({ id: jobs.id, fingerprint: jobs.fingerprint, filterOutcome: jobs.filterOutcome })
      .from(jobs)
      .where(and(inArray(jobs.fingerprint, described.map((d) => d.fingerprint)), eq(jobs.descriptionHtml, "")));
    const byFingerprint = new Map(described.map((d) => [d.fingerprint, d.draft]));
    for (const row of empty) {
      const draft = byFingerprint.get(row.fingerprint)!;
      const requeue = row.filterOutcome === "awaiting_description";
      const [updated] = await db
        .update(jobs)
        .set({
          descriptionHtml: draft.descriptionHtml,
          ...(draft.postedAt && draft.postedAtPrecision === "day"
            ? { postedAt: new Date(draft.postedAt), postedAtPrecision: "day" as const }
            : {}),
          ...(draft.employmentType !== "unknown" ? { employmentType: draft.employmentType } : {}),
          ...(requeue ? { filterOutcome: null, filterFlags: [] } : {}),
        })
        .where(eq(jobs.id, row.id))
        .returning();
      result.descriptionsBackfilled += 1;
      if (requeue && updated) result.newJobs.push(updated);
    }
  }

  // A row held past BODY_HOLD_HOURS without a body is re-queued
  // and scored on its title (`no_body`), so a hold always ends.
  if (LAZY_DESCRIPTION_ADAPTERS.has(adapter.id)) {
    const cutoff = new Date(Date.now() - BODY_HOLD_HOURS * HOUR_MS);
    const expired = await db
      .update(jobs)
      .set({ filterOutcome: null, filterFlags: [] })
      .where(
        and(
          eq(jobs.companyId, company.id),
          isNull(jobs.closedAt),
          eq(jobs.filterOutcome, "awaiting_description"),
          eq(jobs.descriptionHtml, ""),
          sql`${jobs.firstSeenAt} < ${cutoff.toISOString()}`,
        ),
      )
      .returning();
    result.newJobs.push(...expired);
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
  /**
   * Absolute epoch ms after which no model call may START: a call begun later could run past the function's 300 s limit.
   * The hook then leaves the row `passed` and unscored for the backfill.
   */
  modelDeadlineMs?: number;
  /** The employer board's apply URL, when this aggregator copy is `live_on_board`. */
  boardApplyUrl?: string;
}
export type EnrichmentHook = (ctx: EnrichmentContext) => Promise<{ llmCalled: boolean; deferred?: boolean }>;
const noopEnrichment: EnrichmentHook = async () => ({ llmCalled: false });

export interface ProcessNewJobOptions {
  policy: FilterPolicy;
  freshnessPolicy: FreshnessPolicy;
  /** Employers dropped before any model call (2026-09). */
  blocklist: CompanyBlocklist;
  /** How far back a requisition key counts as the same opening (2026-09). */
  dedupeWindowDays: number;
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
  /** See EnrichmentContext.modelDeadlineMs. */
  modelDeadlineMs?: number;
}

/**
 * The filter policy a posting from this company is judged under. With
 * `location.watchlistRelaxOtherUs` on, a watchlist company (one the user chose)
 * has its unlisted-US-state on-site or hybrid roles (`otherUs`, when
 * `ineligible`) read as `soft`, so they pass the filter and reach the scorer.
 * `nonUs` and the per-state settings are unchanged. Off by default, and every
 * other company always uses the policy as configured. Exported so the poll
 * dry run applies the same per-company policy as a real poll.
 */
export function companyFilterPolicy(
  policy: FilterPolicy,
  origin: string | null | undefined,
): FilterPolicy {
  if (origin !== "watchlist") return policy;
  if (!policy.location.watchlistRelaxOtherUs) return policy;
  if (policy.location.otherUs !== "ineligible") return policy;
  return { ...policy, location: { ...policy.location, otherUs: "soft" } };
}

export async function processNewJob(
  job: JobRecord,
  opts: ProcessNewJobOptions,
): Promise<{ outcome: string; classifierUsed: boolean; enrichmentCalled: boolean }> {
  const { policy, freshnessPolicy, classify, enrich, now, isBaselinePoll } = opts;
  const db = getDb();

  const body = bodyRule(job, now);

  // Deterministic title gate BEFORE normalization (docs/history/DESIGN.md §7): a job rejected
  // on title can never pass, regardless of location, so we skip the location
  // classifier entirely. This is the dominant classifier-cost saver: most
  // postings on a board fail on title, and none of them should spend a call.
  const titleReject = titlePrescreen(job.title, policy, {
    employmentType: job.employmentType,
    descriptionHtml: job.descriptionHtml,
  });
  // A contingent-only title (one admitted only
  // with contract or part-time evidence) whose part-time evidence may be in the body it does not have yet
  // waits for that body instead of becoming a permanent `title_mismatch`.
  if (titleReject === "title_mismatch" && body === "hold" && titleMayPass(job.title, policy)) {
    await db
      .update(jobs)
      .set({ filterOutcome: "awaiting_description", filterFlags: [] })
      .where(eq(jobs.id, job.id));
    return { outcome: "awaiting_description", classifierUsed: false, enrichmentCalled: false };
  }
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
    {
      postedAt: job.postedAt,
      firstSeenAt: job.firstSeenAt,
      postedAtPrecision: job.postedAtPrecision,
    },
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

  // A board that fetches bodies lazily fills
  // this row on a later poll, which re-queues it; until then it waits, visible
  // as its own outcome. Only such a board's row waits, and only for
  // BODY_HOLD_HOURS; any other bodiless posting is scored with `no_body`.
  if (body === "hold") {
    await db
      .update(jobs)
      .set({ filterOutcome: "awaiting_description", filterFlags: [] })
      .where(eq(jobs.id, job.id));
    return { outcome: "awaiting_description", classifierUsed: false, enrichmentCalled: false };
  }

  // The company row: its origin selects the per-company filter policy
  // (companyFilterPolicy), and its name and site feed the blocklist and the
  // requisition key below.
  const [companyRow] = await db
    .select({
      origin: companies.origin,
      name: companies.name,
      careersUrl: companies.careersUrl,
      website: companies.website,
    })
    .from(companies)
    .where(eq(companies.id, job.companyId))
    .limit(1);

  // Deterministic employer blocklist, BEFORE the classifier and enrichment.
  // The feed path drops blocked employers at ingestion, but a company can also
  // arrive by promotion or by CSV, so the check runs here too.
  const blockedReason = companyRow
    ? blockedCompanyReason(
        { name: companyRow.name, website: companyRow.website ?? companyRow.careersUrl },
        opts.blocklist,
      )
    : null;
  if (blockedReason) {
    await db
      .update(jobs)
      .set({ filterOutcome: "blocked_company", filterFlags: [`blocked:${blockedReason}`] })
      .where(eq(jobs.id, job.id));
    return { outcome: "blocked_company", classifierUsed: false, enrichmentCalled: false };
  }

  // Requisition-level dedupe, also BEFORE any model call. The fingerprint keys
  // on the apply URL, so one requisition listed under four LinkedIn URLs became
  // four job rows, four enrichment calls and four Slack sends inside ten
  // seconds. This is the coarser identity that collapses them.
  const reqKey = companyRow ? requisitionKey(companyRow.name, job.title, job) : "";
  let confirmsUnverified: string[] = [];
  let liveOnBoard = false;
  let boardApplyUrl: string | undefined;
  if (reqKey) {
    const decision = await decideRequisition(job, reqKey, now, opts.dedupeWindowDays);
    if (decision.kind === "duplicate") {
      await db
        .update(jobs)
        .set({
          reqKey,
          duplicateOfJobId: decision.of,
          filterOutcome: "duplicate",
          filterFlags: [],
        })
        .where(eq(jobs.id, job.id));
      return { outcome: "duplicate", classifierUsed: false, enrichmentCalled: false };
    }
    confirmsUnverified = decision.kind === "confirms" ? decision.supersedes : [];
    await db.update(jobs).set({ reqKey }).where(eq(jobs.id, job.id));
    // An aggregator copy of a
    // requisition the employer's own board still lists open. The board rows
    // predate requisition keys (null key) and sit outside the merge window,
    // so the sibling lookup above never saw them and the copy was scored as
    // unverified. The board poll is the proof of life the cap asks for.
    if (companyRow && !isEmployerBoardUrl(job.applyUrl)) {
      // A lookup failure costs the flag, never the row.
      const twin = await findOpenBoardTwin(job, companyRow.name, reqKey).catch(() => null);
      if (twin) {
        liveOnBoard = true;
        boardApplyUrl = twin.applyUrl;
        if (!twin.reqKey) await db.update(jobs).set({ reqKey }).where(eq(jobs.id, twin.id));
      }
    }
    if (confirmsUnverified.length > 0) {
      // The employer's own board now backs a requisition that was only ever
      // seen on an aggregator. This copy becomes the canonical one and is
      // scored on its merits, so a confirmed requisition can earn the instant
      // alert the aggregator copy was vetoed from. The aggregator copies point
      // at it, and any not yet digested are withdrawn from the next digest so
      // the user does not see the same opening twice.
      await db
        .update(jobs)
        .set({ duplicateOfJobId: job.id })
        .where(inArray(jobs.id, confirmsUnverified));
      await db
        .update(jobs)
        .set({ route: "none" })
        .where(
          and(
            inArray(jobs.id, confirmsUnverified),
            eq(jobs.route, "digest"),
            eq(jobs.status, "new"),
          ),
        );
    }
  }

  const effectivePolicy = companyFilterPolicy(policy, companyRow?.origin);

  const normalization = await normalizeJob(
    {
      title: job.title,
      locations: job.locations,
      descriptionHtml: job.descriptionHtml,
      workplaceType: job.workplaceType,
      compCurrency: job.compCurrency,
    },
    effectivePolicy,
    classify,
  );

  const filter = applyFilter(
    {
      title: job.title,
      employmentType: job.employmentType,
      locationEligibility: normalization.locationEligibility,
      descriptionHtml: job.descriptionHtml,
      // The source's own structured arrangement, never the location rules'
      // inference: the prescreen drops on it, and a city-listed remote seat
      // read as on-site would be a silent loss.
      workplaceType: job.workplaceType,
    },
    effectivePolicy,
  );

  // Deterministic evidence for the scorer: stated hours and contract wording
  // (evidence only; the scorer's reading decides `contractOrTemp` and
  // `hoursPerWeek`), board confirmation, and a posting judged on its title
  // because no body exists or will arrive.
  const evidenceFlags = [
    ...detectEmploymentTerms({
      title: job.title,
      descriptionHtml: job.descriptionHtml,
      employmentType: job.employmentType,
    }),
    ...(confirmsUnverified.length > 0 ? ["confirmed_on_board"] : []),
    ...(liveOnBoard ? ["live_on_board"] : []),
    ...(body === "no_body" ? ["no_body"] : []),
  ];

  await db
    .update(jobs)
    .set({
      workplaceType: normalization.workplaceType,
      locationEligibility: normalization.locationEligibility,
      normalizationMethod: normalization.method,
      normalizationConfidence: normalization.confidence,
      normalizationRule: normalization.rule,
      filterOutcome: filter.outcome,
      // The rules' location observations ride along as evidence for the model:
      // "both a US and a non-US option were listed" and "the body states a
      // residency requirement" are facts the eligibility verdict discards.
      filterFlags: [...filter.flags, ...normalization.locationFlags, ...evidenceFlags],
    })
    .where(eq(jobs.id, job.id));

  let enrichmentCalled = false;
  if (filter.outcome === "passed") {
    const enriched = await enrich({
      job,
      locationEligibility: normalization.locationEligibility,
      flags: [...filter.flags, ...normalization.locationFlags, ...evidenceFlags],
      // effectiveAt is non-null whenever verdict !== "stale". Pass the instant
      // ceiling so an "aging" posting (within the ingest window but past the
      // instant window) is scored but can only ever route to digest (§5.6).
      freshness: {
        effectiveAt: effectiveAt as Date,
        now,
        maxInstantAgeMs: freshnessPolicy.instantMaxAgeHours * HOUR_MS,
      },
      modelDeadlineMs: opts.modelDeadlineMs,
      boardApplyUrl,
    });
    enrichmentCalled = enriched.llmCalled;
  }

  return {
    outcome: filter.outcome,
    classifierUsed: normalization.classifierUsed,
    enrichmentCalled,
  };
}

/**
 * Write requisition keys for a whole batch BEFORE any row in it is processed.
 *
 * The key used to be written only when a row was processed, so two copies of
 * one requisition inserted in the same batch (identical `first_seen_at`, to the
 * millisecond) could each fail to see the other, depending on which had the
 * smaller id. That was the IRIS pattern the key was built for, and twelve days
 * after the fix it had let fourteen requisitions through with two to five
 * copies each. With every key written up front, each row sees its siblings.
 */
export async function assignRequisitionKeys(batch: JobRecord[]): Promise<void> {
  if (batch.length === 0) return;
  const db = getDb();
  const companyIds = [...new Set(batch.map((job) => job.companyId))];
  const rows = await db
    .select({ id: companies.id, name: companies.name })
    .from(companies)
    .where(inArray(companies.id, companyIds));
  const names = new Map(rows.map((row) => [row.id, row.name]));
  for (const job of batch) {
    const name = names.get(job.companyId);
    const key = name ? requisitionKey(name, job.title, job) : "";
    if (key) await db.update(jobs).set({ reqKey: key }).where(eq(jobs.id, job.id));
  }
}

export type RequisitionDecision =
  | { kind: "new" }
  | { kind: "duplicate"; of: string }
  | { kind: "confirms"; supersedes: string[] };

/**
 * Whether this row is a new requisition, a copy of one already here, or the
 * employer-board confirmation of one previously seen only on an aggregator.
 *
 * The canonical copy is the one an employer board backs, then the earliest,
 * then the smallest id, so the winner never depends on processing order and a
 * LinkedIn mirror cannot beat the Lever posting it mirrors.
 */
async function decideRequisition(
  job: JobRecord,
  reqKey: string,
  now: Date,
  dedupeWindowDays: number,
): Promise<RequisitionDecision> {
  const db = getDb();
  const windowStart = new Date(now.getTime() - dedupeWindowDays * 24 * HOUR_MS);
  const siblings = await db
    .select({
      id: jobs.id,
      applyUrl: jobs.applyUrl,
      firstSeenAt: jobs.firstSeenAt,
      filterOutcome: jobs.filterOutcome,
    })
    .from(jobs)
    .where(
      and(
        eq(jobs.reqKey, reqKey),
        sql`${jobs.id} <> ${job.id}`,
        sql`${jobs.firstSeenAt} >= ${windowStart.toISOString()}`,
      ),
    );
  return requisitionDecision(
    { id: job.id, applyUrl: job.applyUrl, firstSeenAt: job.firstSeenAt },
    siblings,
  );
}

/**
 * The open employer-board row for this aggregator copy's requisition, or null.
 * Two steps, because a company can hold a thousand open rows
 * (Workday tenants) and a query returning every body is the kind of large
 * Neon HTTP response that fails: first the light columns, narrowed to board
 * URLs whose title normalizes the same; then bodies only for those, since the
 * requisition key's contingent bucket reads the body.
 */
export async function findOpenBoardTwin(
  job: Pick<JobRecord, "id" | "companyId" | "firstSeenAt">,
  companyName: string,
  reqKey: string,
): Promise<{ id: string; reqKey: string | null; applyUrl: string } | null> {
  if (!reqKey) return null;
  const db = getDb();
  const light = await db
    .select({ id: jobs.id, title: jobs.title, applyUrl: jobs.applyUrl, reqKey: jobs.reqKey })
    .from(jobs)
    .where(and(eq(jobs.companyId, job.companyId), isNull(jobs.closedAt), sql`${jobs.id} <> ${job.id}`));
  const title = reqKey.split("::")[1];
  const candidates = light.filter(
    (row) =>
      isEmployerBoardUrl(row.applyUrl) &&
      (row.reqKey ? row.reqKey === reqKey : normalizeReqTitle(row.title, companyName).replace(/\s+/g, "-") === title),
  );
  if (candidates.length === 0) return null;
  const full = await db
    .select({
      id: jobs.id,
      title: jobs.title,
      applyUrl: jobs.applyUrl,
      reqKey: jobs.reqKey,
      descriptionHtml: jobs.descriptionHtml,
      compMin: jobs.compMin,
      compMax: jobs.compMax,
      firstSeenAt: jobs.firstSeenAt,
    })
    .from(jobs)
    .where(inArray(jobs.id, candidates.slice(0, 20).map((row) => row.id)));
  return openBoardTwin(reqKey, companyName, full, job.firstSeenAt);
}


/** How far before the copy's first sighting a board row may have appeared and still be its twin. */
export const BOARD_TWIN_WINDOW_DAYS = 30;

/**
 * The open employer-board row that is the same requisition as an aggregator
 * copy, or null. The key is always
 * recomputed from the board row (company, title and contingent bucket; a
 * stored key could have been written from a title alone), and the board row
 * must have appeared within BOARD_TWIN_WINDOW_DAYS of the copy, so an older
 * requisition with the same title never vouches for a new copy. Of several,
 * the board row first seen nearest the copy wins.
 */
export function openBoardTwin<
  T extends {
    id: string;
    title: string;
    applyUrl: string;
    reqKey: string | null;
    descriptionHtml?: string | null;
    compMin?: number | null;
    compMax?: number | null;
    firstSeenAt?: Date | null;
  },
>(reqKey: string, companyName: string, openRows: T[], copyFirstSeenAt?: Date | null): T | null {
  if (!reqKey) return null;
  const earliest = copyFirstSeenAt ? copyFirstSeenAt.getTime() - BOARD_TWIN_WINDOW_DAYS * 24 * HOUR_MS : null;
  const matches = openRows.filter(
    (row) =>
      isEmployerBoardUrl(row.applyUrl) &&
      requisitionKey(companyName, row.title, row) === reqKey &&
      (earliest === null || (row.firstSeenAt != null && row.firstSeenAt.getTime() >= earliest)),
  );
  if (!copyFirstSeenAt) return matches[0] ?? null;
  const distance = (row: T) => Math.abs((row.firstSeenAt?.getTime() ?? 0) - copyFirstSeenAt.getTime());
  return [...matches].sort((a, b) => distance(a) - distance(b))[0] ?? null;
}

export interface RequisitionSibling {
  id: string;
  applyUrl: string;
  firstSeenAt: Date;
  filterOutcome: string | null;
}

/**
 * The pure half of `decideRequisition`, so the rules can be tested without a
 * database. `siblings` are the other rows sharing the requisition key inside
 * the merge window.
 */
export function requisitionDecision(
  self: { id: string; applyUrl: string; firstSeenAt: Date },
  siblings: RequisitionSibling[],
): RequisitionDecision {
  const live = siblings.filter((s) => s.filterOutcome !== "duplicate");
  if (live.length === 0) return { kind: "new" };

  const onBoard = isEmployerBoardUrl(self.applyUrl);
  const scored = live.filter((s) => s.filterOutcome === "passed");
  if (scored.length > 0) {
    if (onBoard && scored.every((s) => !isEmployerBoardUrl(s.applyUrl))) {
      return { kind: "confirms", supersedes: scored.map((s) => s.id) };
    }
    const first = [...scored].sort(compareCanonical)[0];
    return { kind: "duplicate", of: first.id };
  }

  // Nothing scored yet: siblings from this same batch, still unprocessed.
  // Only rows from this batch window count: a row left unprocessed by a crash
  // days ago must not hold every later copy of its requisition hostage.
  const pending = live.filter(
    (s) =>
      s.filterOutcome === null &&
      Math.abs(s.firstSeenAt.getTime() - self.firstSeenAt.getTime()) < HOUR_MS,
  );
  const best = [...pending, self].sort(compareCanonical)[0];
  return best.id === self.id ? { kind: "new" } : { kind: "duplicate", of: best.id };
}

function compareCanonical(
  a: { id: string; applyUrl: string; firstSeenAt: Date },
  b: { id: string; applyUrl: string; firstSeenAt: Date },
): number {
  const board = Number(!isEmployerBoardUrl(a.applyUrl)) - Number(!isEmployerBoardUrl(b.applyUrl));
  if (board !== 0) return board;
  const time = a.firstSeenAt.getTime() - b.firstSeenAt.getTime();
  if (time !== 0) return time;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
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
  /** Feed jobs left for the next run when the loop deadline hit. */
  feedJobsDeferred?: number;
}

/**
 * A deadline on the feed-job loop.
 * Model calls may take 120 s each inside a 300 s function, and the loop had no
 * deadline check, so a poll that enriched several jobs could be killed mid-row.
 * Work not started by this point waits for the next run, which picks it up
 * before its own new jobs.
 */
export const FEED_JOB_DEADLINE_MS = 240_000;

/**
 * No model call starts after this point in a poll:
 * the function limit is 300 s and one enrichment call may take up to
 * MODEL_CALL_TIMEOUT_MS (120 s), so a call started later could be killed
 * mid-flight. A row reached after it stays `passed` and unscored, and the
 * next poll's backfill scores it.
 */
export const MODEL_CALL_DEADLINE_MS = 170_000;

/**
 * The order feed jobs are processed in: oldest first, stable within equal
 * timestamps, so when the deadline defers work it is the newest postings that
 * wait for the next run (their freshness window is the longest).
 */
export function orderFeedQueue<T extends { firstSeenAt: Date }>(queue: T[]): T[] {
  return [...queue]
    .map((job, index) => ({ job, index }))
    .sort((a, b) => a.job.firstSeenAt.getTime() - b.job.firstSeenAt.getTime() || a.index - b.index)
    .map((entry) => entry.job);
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

/**
 * True when an ACTIVE company can never be board-polled because it carries no
 * resolved board coordinates: an unknown ATS (no adapter exists) or a null/empty
 * slug (every board adapter keys off atsSlug). Such a row is a data contradiction
 * — an operator flipping an unresolved company to active (via the watchlist edit
 * UI / the `watchlist.update_company` Steerable action, neither of which checks
 * pollability) is the usual cause. Left alone it throws on every tick, and
 * because the failure is NOT a definitive 404/410 the board-gone retire never
 * fires — so consecutiveFailures pins at the flagged threshold and the daily
 * check reports "degraded" forever. The poll routes it back to the resolve queue
 * instead (see pollAndPersist), where the background resolver re-attempts it.
 */
export function isUnpollableActiveBoard(company: Pick<CompanyRecord, "status" | "atsType" | "atsSlug">): boolean {
  return company.status === "active" && (company.atsType === "unknown" || !company.atsSlug);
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
  blocklist: CompanyBlocklist;
  dedupeWindowDays: number;
  classify?: ClassifyFn;
  enrich: EnrichmentHook;
  now: Date;
  /** Absolute epoch ms after which a heavy adapter should yield (see fetchPostings). */
  deadlineMs?: number;
  /** Absolute epoch ms after which no model call starts (MODEL_CALL_DEADLINE_MS). */
  modelDeadlineMs?: number;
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

  // Self-heal an active-but-unpollable row (no resolved board coordinates)
  // BEFORE spending a poll on it. Route it back to the resolve queue and re-arm
  // the background resolver (resolveAttempts → 0) instead of throwing every tick
  // and pinning consecutiveFailures at the flagged threshold forever — the
  // "was never pollable" analogue of the board-gone retire below. Not counted as
  // a failure or an outage: the row simply wasn't ready to poll.
  if (isUnpollableActiveBoard(company)) {
    await db
      .update(companies)
      .set({ status: "resolve_failed", resolveAttempts: 0, lastPolledAt: polledAt })
      .where(eq(companies.id, company.id));
    console.warn(
      JSON.stringify({ at: "pollCompany", company: company.name, requeued: "unresolved_board" }),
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

  // First successful poll of this company → baseline. firstSeenAt is "now" for
  // its entire back-catalog, so missing-postedAt jobs read as unknown-age and
  // are grounded silently rather than flooding (§5.6).
  const isBaselinePoll = company.lastSuccessAt === null;
  try {
    const result = await pollCompany(company, ctx.deadlineMs, { policy: ctx.policy });
    if (result.error) throw new Error(result.error);

    let llmCallsClassifier = 0;
    let llmCallsEnrichment = 0;
    await assignRequisitionKeys(result.newJobs);
    for (const job of result.newJobs) {
      const processed = await processNewJob(job, {
        policy: ctx.policy,
        freshnessPolicy: ctx.freshnessPolicy,
        blocklist: ctx.blocklist,
        dedupeWindowDays: ctx.dedupeWindowDays,
        classify: ctx.classify,
        enrich: ctx.enrich,
        now: ctx.now,
        isBaselinePoll,
        modelDeadlineMs: ctx.modelDeadlineMs,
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
    // One-shot config upgrades: applied BEFORE this run reads the filter and
    // freshness settings, so it polls and filters under the upgraded config.
    // The enrichment hook's settings (profile, gate policy, tracks) are read
    // when the hook is built, which is before runPoll, so the callers that
    // build hooks (`buildPollHooks`) apply pending upgrades first; this call
    // is then a no-op for them and still covers callers that pass their own
    // hooks. Failures are isolated: an
    // upgrade that can't apply logs, stays pending for the next run, and
    // never blocks polling.
    try {
      const { applyPendingConfigUpgrades } = await import("./config-upgrades");
      const upgrade = await applyPendingConfigUpgrades();
      if (upgrade.applied) {
        console.log(
          JSON.stringify({ at: "configUpgrade", id: upgrade.upgradeId, steps: upgrade.steps }),
        );
      }
    } catch (error) {
      console.error(
        `config upgrade failed (non-fatal, retries next poll): ${
          error instanceof Error ? error.message : error
        }`,
      );
    }

    const [policy, freshnessPolicy, seniorityPolicy, blocklist, dedupeWindowDays] =
      await Promise.all([
        getFilterPolicy(),
        getFreshnessPolicy(),
        getSeniorityPolicy(),
        getCompanyBlocklist(),
        getDedupeWindowDays(),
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
          blocklist,
          dedupeWindowDays,
          classify: options.classify,
          enrich,
          now,
          // Yield the heaviest boards before the run's wall-clock budget is
          // spent, so no single adapter can run the function to its 300s kill.
          deadlineMs: startedMs + timeBudgetMs,
          modelDeadlineMs: startedMs + MODEL_CALL_DEADLINE_MS,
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
        blocklist,
        deadlineMs: startedMs + timeBudgetMs,
      });
      summary.feedsDue = feeds.feedsDue;
      summary.feedsPolled = feeds.feedsPolled;
      summary.jobsSeenFeed = feeds.jobsSeenFeed;
      summary.jobsNewFeed = feeds.jobsNewFeed;
      summary.errors.push(...feeds.errors);
      await assignRequisitionKeys(feeds.newJobs);
      // Feed rows an earlier run inserted but never processed (its deadline
      // hit), within the ingest window, go first; then this run's new rows.
      const { listFeedAdapters } = await import("@/adapters/feed-registry");
      const feedKinds = listFeedAdapters().map((adapter) => adapter.id);
      const newIds = feeds.newJobs.map((job) => job.id);
      const deferred =
        feedKinds.length === 0
          ? []
          : await db
              .select()
              .from(jobs)
              .where(
                and(
                  isNull(jobs.filterOutcome),
                  inArray(jobs.source, feedKinds),
                  sql`${jobs.firstSeenAt} >= ${new Date(now.getTime() - freshnessPolicy.maxIngestAgeHours * HOUR_MS).toISOString()}`,
                  ...(newIds.length > 0 ? [notInArray(jobs.id, newIds)] : []),
                ),
              )
              .limit(200);
      const queue = [...orderFeedQueue(deferred), ...orderFeedQueue(feeds.newJobs)];
      let started = 0;
      for (const job of queue) {
        if (Date.now() - startedMs >= FEED_JOB_DEADLINE_MS) {
          summary.feedJobsDeferred = queue.length - started;
          summary.outOfBudget = true;
          break;
        }
        started += 1;
        // Feed jobs are never a baseline poll: the feed query is age-bounded
        // (maxAgeDays) and postings carry a source postedAt, so the freshness
        // gate judges them on real posting age like any live board job.
        const processed = await processNewJob(job, {
          policy,
          freshnessPolicy,
          blocklist,
          dedupeWindowDays,
          classify: options.classify,
          enrich,
          now,
          isBaselinePoll: false,
          modelDeadlineMs: startedMs + MODEL_CALL_DEADLINE_MS,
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
          modelDeadlineMs: startedMs + MODEL_CALL_DEADLINE_MS,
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
