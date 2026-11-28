import { and, count, desc, eq, gte, ilike, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "@/db/client";
import { companies, enrichments, jobs, notifications } from "@/db/schema";
import { readSetting, writeSetting } from "@/core/settings";
import { formatPay, htmlToText, LAST_REVIEW_KEY, type JobListRow, type ListFilters, type StatusTarget } from "./jobs";

/**
 * The database half of `npm run jobs`. Reads use the newest enrichment row per
 * job; writes go through the same mutations the dashboard uses.
 */

function latestEnrichments() {
  return getDb()
    .selectDistinctOn([enrichments.jobId], {
      jobId: enrichments.jobId,
      score: enrichments.score,
      modelScore: enrichments.modelScore,
      track: enrichments.track,
      rationale: enrichments.rationale,
      createdAt: enrichments.createdAt,
    })
    .from(enrichments)
    .orderBy(enrichments.jobId, desc(enrichments.createdAt))
    .as("latest");
}

export async function getLastReviewAt(): Promise<Date | null> {
  const value = await readSetting(LAST_REVIEW_KEY, z.string());
  return value ? new Date(value) : null;
}

export async function markReviewed(now: Date = new Date()): Promise<void> {
  await writeSetting(LAST_REVIEW_KEY, z.string(), now.toISOString());
}

export async function resolveSince(filters: ListFilters, now: Date): Promise<{ since: Date; note: string | null }> {
  if (filters.since !== "last-review") return { since: filters.since, note: null };
  const last = await getLastReviewAt();
  if (last) return { since: last, note: null };
  return { since: new Date(now.getTime() - 7 * 86_400_000), note: "no review recorded yet; showing the last 7 days" };
}

/**
 * The `jobs list` query, unexecuted (exported so a test can read its SQL).
 * "Since" means new to the user since then: a scored job counts from when its
 * latest score was written, so a job scored after the last review (held back
 * by --max-scores, deferred, backfilled or rescored) still shows under
 * `--since last-review`; an unscored job (listed with `--all`) counts from when
 * it was first seen.
 */
export function listJobsQuery(filters: ListFilters, since: Date) {
  const db = getDb();
  const latest = latestEnrichments();
  const conditions = [
    or(
      and(isNotNull(latest.score), gte(latest.createdAt, since)),
      and(isNull(latest.score), gte(jobs.firstSeenAt, since)),
    ),
    filters.all ? undefined : isNotNull(latest.score),
    filters.minScore === undefined ? undefined : gte(latest.score, filters.minScore),
    filters.routes?.length ? inArray(jobs.route, filters.routes) : undefined,
    filters.statuses?.length ? inArray(jobs.status, filters.statuses) : undefined,
    filters.track ? eq(latest.track, filters.track) : undefined,
    filters.company ? ilike(companies.name, `%${filters.company}%`) : undefined,
    filters.text ? or(ilike(jobs.title, `%${filters.text}%`), ilike(companies.name, `%${filters.text}%`)) : undefined,
  ].filter((condition) => condition !== undefined);
  return db
    .select({
      id: jobs.id,
      title: jobs.title,
      company: companies.name,
      score: latest.score,
      modelScore: latest.modelScore,
      track: latest.track,
      rationale: latest.rationale,
      route: jobs.route,
      status: jobs.status,
      trackStatus: jobs.trackStatus,
      filterOutcome: jobs.filterOutcome,
      workplaceType: jobs.workplaceType,
      locations: jobs.locations,
      compMin: jobs.compMin,
      compMax: jobs.compMax,
      compCurrency: jobs.compCurrency,
      compPeriod: jobs.compPeriod,
      postedAt: jobs.postedAt,
      firstSeenAt: jobs.firstSeenAt,
      applyUrl: jobs.applyUrl,
    })
    .from(jobs)
    .innerJoin(companies, eq(companies.id, jobs.companyId))
    .leftJoin(latest, eq(latest.jobId, jobs.id))
    .where(and(...conditions))
    .orderBy(sql`${latest.score} desc nulls last`, desc(jobs.firstSeenAt))
    .limit(filters.limit);
}

export async function listJobs(filters: ListFilters, since: Date): Promise<JobListRow[]> {
  const rows = await listJobsQuery(filters, since);
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    company: row.company,
    score: row.score,
    modelScore: row.modelScore,
    track: row.track,
    route: row.route,
    status: row.status,
    trackStatus: row.trackStatus,
    filterOutcome: row.filterOutcome,
    workplaceType: row.workplaceType,
    locations: row.locations,
    pay: formatPay(row),
    postedAt: row.postedAt?.toISOString() ?? null,
    firstSeenAt: row.firstSeenAt.toISOString(),
    applyUrl: row.applyUrl,
    rationale: row.rationale ? row.rationale.split("\n")[0].slice(0, 240) : null,
  }));
}

/** Resolve a full id or a unique prefix to a job id. */
export async function resolveJobId(id: { exact: string } | { prefix: string }): Promise<string> {
  if ("exact" in id) return id.exact;
  const rows = await getDb()
    .select({ id: jobs.id })
    .from(jobs)
    .where(sql`${jobs.id}::text like ${`${id.prefix}%`}`)
    .limit(2);
  if (rows.length === 0) throw new Error(`no job id starts with ${id.prefix}`);
  if (rows.length > 1) throw new Error(`more than one job id starts with ${id.prefix}; give more characters`);
  return rows[0].id;
}

export async function showJob(id: string, options: { fullDescription?: boolean } = {}) {
  const db = getDb();
  const [row] = await db
    .select({ job: jobs, company: companies })
    .from(jobs)
    .innerJoin(companies, eq(companies.id, jobs.companyId))
    .where(eq(jobs.id, id))
    .limit(1);
  if (!row) return null;
  const [enrichment] = await db
    .select()
    .from(enrichments)
    .where(eq(enrichments.jobId, id))
    .orderBy(desc(enrichments.createdAt))
    .limit(1);
  const sent = await db
    .select({ type: notifications.type, sentAt: notifications.sentAt })
    .from(notifications)
    .where(eq(notifications.jobId, id));
  const text = htmlToText(row.job.descriptionHtml);
  const limit = options.fullDescription ? Infinity : 8_000;
  return {
    id: row.job.id,
    title: row.job.title,
    company: {
      name: row.company.name,
      careersUrl: row.company.careersUrl,
      website: row.company.website ?? null,
      industryTags: row.company.industryTags,
      notes: row.company.notes,
      about: row.company.about ?? null,
    },
    source: row.job.source,
    applyUrl: row.job.applyUrl,
    locations: row.job.locations,
    workplaceType: row.job.workplaceType,
    locationEligibility: row.job.locationEligibility,
    employmentType: row.job.employmentType,
    pay: formatPay(row.job),
    postedAt: row.job.postedAt?.toISOString() ?? null,
    firstSeenAt: row.job.firstSeenAt.toISOString(),
    closedAt: row.job.closedAt?.toISOString() ?? null,
    filterOutcome: row.job.filterOutcome,
    filterFlags: row.job.filterFlags,
    route: row.job.route,
    status: row.job.status,
    trackStatus: row.job.trackStatus,
    score: enrichment?.score ?? null,
    modelScore: enrichment?.modelScore ?? null,
    track: enrichment?.track ?? null,
    rationale: enrichment?.rationale ?? null,
    flags: enrichment ? Object.keys(enrichment.flags) : [],
    verdict: enrichment?.verdict ?? null,
    scoredBy: enrichment?.model ?? null,
    scoredAt: enrichment?.createdAt.toISOString() ?? null,
    notifications: sent.map((n) => ({ type: n.type, sentAt: n.sentAt?.toISOString() ?? null })),
    description: text.length > limit ? `${text.slice(0, limit)}\n[... truncated; --full for all ${text.length} characters]` : text,
  };
}

export async function setStatus(id: string, target: StatusTarget) {
  if (target.field === "status") {
    const { setJobStatusMutation } = await import("@/core/mutations/jobs");
    const result = await setJobStatusMutation({ id, status: target.value });
    if (!result) throw new Error(`job ${id} not found`);
    return { id, status: result.status, previous: result.prior.status };
  }
  const { setJobTrackStatusMutation } = await import("@/core/mutations/tracker");
  const result = await setJobTrackStatusMutation({ id, status: target.value });
  if (!result) throw new Error(`job ${id} not found`);
  return { id, trackStatus: result.trackStatus, previous: result.prior.trackStatus };
}

/** Where recent jobs went: filter outcomes, routes, and the titles the net rejected most. */
export async function jobStats(since: Date) {
  const db = getDb();
  const outcomes = await db
    .select({ outcome: jobs.filterOutcome, n: count() })
    .from(jobs)
    .where(gte(jobs.firstSeenAt, since))
    .groupBy(jobs.filterOutcome);
  const routes = await db
    .select({ route: jobs.route, n: count() })
    .from(jobs)
    .where(and(gte(jobs.firstSeenAt, since), eq(jobs.filterOutcome, "passed")))
    .groupBy(jobs.route);
  const latest = latestEnrichments();
  const scores = await db
    .select({ score: latest.score, n: count() })
    .from(jobs)
    .innerJoin(latest, eq(latest.jobId, jobs.id))
    .where(and(gte(jobs.firstSeenAt, since), isNotNull(latest.score)))
    .groupBy(latest.score);
  const rejectedTitles = await db
    .select({ title: jobs.title, n: count() })
    .from(jobs)
    .where(and(gte(jobs.firstSeenAt, since), eq(jobs.filterOutcome, "title_mismatch")))
    .groupBy(jobs.title)
    .orderBy(desc(count()))
    .limit(15);
  return {
    since: since.toISOString(),
    filterOutcomes: Object.fromEntries(outcomes.map((row) => [row.outcome ?? "unprocessed", Number(row.n)])),
    routes: Object.fromEntries(routes.map((row) => [row.route ?? "unscored", Number(row.n)])),
    scores: Object.fromEntries(
      scores.sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).map((row) => [String(row.score), Number(row.n)]),
    ),
    topRejectedTitles: rejectedTitles.map((row) => ({ title: row.title, count: Number(row.n) })),
  };
}

export interface RescoreCandidate {
  id: string;
  title: string;
  company: string;
  score: number | null;
}

/** Scored, still-open jobs first seen since `since`, newest first. */
export async function rescoreCandidates(options: { since: Date; limit: number; ids?: string[]; minScore?: number }): Promise<RescoreCandidate[]> {
  const db = getDb();
  const latest = latestEnrichments();
  const rows = await db
    .select({ id: jobs.id, title: jobs.title, company: companies.name, score: latest.score })
    .from(jobs)
    .innerJoin(companies, eq(companies.id, jobs.companyId))
    .innerJoin(latest, eq(latest.jobId, jobs.id))
    .where(
      and(
        eq(jobs.filterOutcome, "passed"),
        ne(jobs.status, "archived"),
        sql`${jobs.closedAt} is null`,
        options.ids?.length ? inArray(jobs.id, options.ids) : gte(jobs.firstSeenAt, options.since),
        options.minScore === undefined ? undefined : gte(latest.score, options.minScore),
      ),
    )
    .orderBy(desc(jobs.firstSeenAt))
    .limit(options.limit);
  return rows;
}

/**
 * Re-score jobs with the current profile, directives, tracks and gate policy.
 * One model call per job (two when a job reaches the instant bar and the
 * second reading is on). Old postings route to the digest at most, because
 * the instant bar is judged on posting age. Keeps only the newest enrichment
 * per job, as the backfill does.
 */
export async function rescore(
  candidates: RescoreCandidate[],
  onResult: (line: { id: string; title: string; before: number | null; after: number | null; route: string | null }) => void,
): Promise<{ rescored: number; stoppedEarly: string | null }> {
  const db = getDb();
  const { createEnrichmentHook } = await import("@/llm/enrichment-hook");
  const { getFreshnessPolicy } = await import("@/core/settings");
  const { effectivePostedAt, HOUR_MS } = await import("@/core/freshness");
  const { bodyRule, withBodyFlag } = await import("@/core/body-rule");
  const enrich = await createEnrichmentHook();
  const freshnessPolicy = await getFreshnessPolicy();
  let rescored = 0;
  for (const candidate of candidates) {
    const [job] = await db.select().from(jobs).where(eq(jobs.id, candidate.id)).limit(1);
    if (!job) continue;
    const now = new Date();
    const result = await enrich({
      job,
      locationEligibility: job.locationEligibility,
      flags: withBodyFlag(job.filterFlags, bodyRule(job, now)),
      freshness: {
        effectiveAt: effectivePostedAt(job, { isBaselinePoll: false }) ?? job.firstSeenAt,
        now,
        maxInstantAgeMs: freshnessPolicy.instantMaxAgeHours * HOUR_MS,
      },
    });
    if (result.deferred) return { rescored, stoppedEarly: "the model provider is unavailable (see `npm run doctor`)" };
    if (!result.llmCalled) return { rescored, stoppedEarly: "the weekly enrichment cap is reached" };
    await db.execute(sql`
      delete from ${enrichments}
      where job_id = ${job.id}
        and id <> (
          select id from ${enrichments}
          where job_id = ${job.id}
          order by created_at desc, id desc
          limit 1
        )
    `);
    rescored += 1;
    const [after] = await db
      .select({ score: enrichments.score })
      .from(enrichments)
      .where(eq(enrichments.jobId, job.id))
      .orderBy(desc(enrichments.createdAt))
      .limit(1);
    const [routed] = await db.select({ route: jobs.route }).from(jobs).where(eq(jobs.id, job.id)).limit(1);
    onResult({ id: job.id, title: `${candidate.title} — ${candidate.company}`, before: candidate.score, after: after?.score ?? null, route: routed?.route ?? null });
  }
  return { rescored, stoppedEarly: null };
}
