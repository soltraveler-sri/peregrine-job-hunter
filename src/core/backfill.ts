import { and, desc, eq, gte, isNull, notInArray, or, sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import { enrichments, jobs } from "@/db/schema";
import { getUsageThisWeek } from "@/llm/caps";
import { applyFilter } from "./filter";
import { bodyRule, withBodyFlag } from "./body-rule";
import { effectivePostedAt, HOUR_MS } from "./freshness";
import { normalizeJob, type ClassifyFn } from "./normalize";
import type { EnrichmentHook } from "./pipeline";
import type { FilterPolicy, FreshnessPolicy } from "./types";

/**
 * Backfill — funnel integrity (DESIGN-V2 §6).
 *
 * v1 caps are a spend ceiling but were also a data-loss ceiling: jobs that
 * passed the filter while caps were exhausted sat permanently unscored, and
 * jobs whose classifier call was capped sat permanently at eligibility
 * 'unknown'. Feeds (V2-2+) add volume, so caps WILL bind. Backfill spends each
 * run's leftover cap headroom on that backlog and re-routes, turning caps from
 * data-loss controls into order-of-work controls.
 *
 * Cap-safe by construction: every call still goes through the atomic
 * `tryConsume` inside the enrichment hook / classifier, and we stop while a
 * `reserve` (default 5) remains so the next live run is never starved.
 * Newest-first throughout (actionability). Runs after the boards/feeds phases
 * with whatever wall-clock budget is left.
 */

export const BACKFILL_RESERVE = 5;

export interface BackfillResult {
  enrichments: number;
  classifications: number;
}

export interface RunBackfillOptions {
  policy: FilterPolicy;
  /** Age thresholds (§5.6): backfill never spends a cap on a stale posting. */
  freshnessPolicy: FreshnessPolicy;
  /** Real enrichment hook. Undefined (no operator profile) → enrichment backfill is skipped. */
  enrich?: EnrichmentHook;
  /** Real classifier. Undefined → classification backfill is skipped. */
  classify?: ClassifyFn;
  /** Clock for the freshness gate (§5.5). */
  now: Date;
  /** Absolute `Date.now()` deadline; backfill stops cleanly when reached. */
  deadlineMs: number;
  /** No model call starts after this (MODEL_CALL_DEADLINE_MS); defaults to `deadlineMs`. */
  modelDeadlineMs?: number;
  /** Headroom never strip-mined below this, per cap (§6). */
  reserve?: number;
}

export async function runBackfill(opts: RunBackfillOptions): Promise<BackfillResult> {
  const reserve = opts.reserve ?? BACKFILL_RESERVE;
  const result: BackfillResult = { enrichments: 0, classifications: 0 };

  // A backfilled job is only worth a cap if it is still within the ingest-age
  // ceiling — measured from postedAt when present, else firstSeenAt (these are
  // existing rows, so firstSeenAt is a real prior timestamp, never a baseline
  // "now"). Push this into the candidate SQL so stale jobs are never even
  // selected, and the loop can't spin on them (§5.6).
  const freshCutoff = new Date(
    opts.now.getTime() - opts.freshnessPolicy.maxIngestAgeHours * HOUR_MS,
  );

  // Order per §6: enrichment first (clears unscored passed jobs), then
  // classification (resolves 'unknown' eligibility). They draw on independent
  // cap pools; a job flipped unknown→passed by classification is enriched on
  // the next run's enrichment pass ("when headroom returns").
  if (opts.enrich) {
    result.enrichments = await backfillEnrichments(
      opts.enrich,
      reserve,
      opts.now,
      Math.min(opts.deadlineMs, opts.modelDeadlineMs ?? opts.deadlineMs),
      freshCutoff,
      opts.freshnessPolicy,
    );
  }
  if (opts.classify) {
    result.classifications = await backfillClassifications(
      opts.classify,
      opts.policy,
      reserve,
      opts.deadlineMs,
      freshCutoff,
    );
  }
  return result;
}

/**
 * Re-score unscored passed jobs: `route is null` (never enriched — no profile
 * at ingest, or run cut short) OR a digest-routed job carrying a cap_exceeded
 * placeholder. Newest first. The placeholder is replaced (deleted, then the
 * hook inserts a fresh row) so there is never more than one enrichment per
 * job and the dashboard keeps reading a single latest row.
 */
async function backfillEnrichments(
  enrich: EnrichmentHook,
  reserve: number,
  now: Date,
  deadlineMs: number,
  freshCutoff: Date,
  freshnessPolicy: FreshnessPolicy,
): Promise<number> {
  const db = getDb();
  let count = 0;

  while (Date.now() < deadlineMs) {
    const usage = await getUsageThisWeek();
    if (usage.enrichment.remaining <= reserve) break;

    const [job] = await db
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.filterOutcome, "passed"),
          // Within the ingest-age ceiling (§5.6): never spend an enrichment on
          // a stale posting. coalesce(postedAt, firstSeenAt) >= cutoff.
          gte(sql`coalesce(${jobs.postedAt}, ${jobs.firstSeenAt})`, freshCutoff),
          or(
            isNull(jobs.route),
            sql`exists (
              select 1 from ${enrichments} e
              where e.job_id = ${jobs.id}
                and e.score is null
                and e.flags ->> 'cap_exceeded' = 'true'
            )`,
          ),
        ),
      )
      .orderBy(desc(jobs.firstSeenAt))
      .limit(1);

    if (!job) break;

    // The live path's body rule. A lazy
    // board's bodiless row inside its hold waits for its body; any other
    // bodiless row is judged on its title and says so (`no_body`).
    const rule = bodyRule(job, now);
    if (rule === "hold") {
      await db.update(jobs).set({ filterOutcome: "awaiting_description" }).where(eq(jobs.id, job.id));
      continue;
    }

    const { llmCalled, deferred } = await enrich({
      job,
      locationEligibility: job.locationEligibility,
      flags: withBodyFlag(job.filterFlags, rule),
      modelDeadlineMs: deadlineMs,
      // §5.5–5.6: judged on real posting age (postedAt ?? firstSeenAt). A
      // high score on an aging posting re-routes to digest, never a late
      // instant ping.
      freshness: {
        effectiveAt: effectivePostedAt(job, { isBaselinePoll: false }) ?? job.firstSeenAt,
        now,
        maxInstantAgeMs: freshnessPolicy.instantMaxAgeHours * HOUR_MS,
      },
    });

    // Replace the placeholder by keeping ONLY the newest enrichment (the row
    // the hook just wrote). Pruning AFTER the hook is crash-safe: if anything
    // threw before the new row was inserted, the old placeholder survives and
    // the job stays a candidate — backfill never orphans an unscored job.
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

    // deferred ⇒ the model provider is unavailable or the run's model deadline
    // passed. Nothing was stored, the job is still a candidate, and asking
    // again now would only repeat the miss: stop and retry next run.
    if (deferred) break;
    // llmCalled === false ⇒ the cap was hit mid-call (a concurrent live run
    // consumed it between our headroom read and tryConsume). The hook has
    // re-inserted a cap_exceeded placeholder; stop and retry next run.
    if (!llmCalled) break;
    count += 1;
  }

  return count;
}

/**
 * Re-classify PASSED jobs stuck at eligibility 'unknown' because the classifier
 * was capped/unavailable at ingest (`normalizationRule like '%classifier_unavailable%'`).
 * Re-runs normalization with the classifier, re-runs the filter, and updates
 * the normalization + filter columns ONLY — never status, never notifications
 * (§6 guardrail: a passed→ineligible_location flip corrects the inbox but an
 * already-sent alert and an 'alerted' status both stand).
 *
 * Scoped to filterOutcome='passed' deliberately: a title/type-rejected job's
 * outcome is fixed before location matters, so re-classifying it is wasted
 * classifier budget that funnel-relevant jobs need (most rows with an
 * 'unknown' eligibility are title rejects that can never become passed).
 * Their stale 'unknown' eligibility is harmless — they're excluded by title
 * regardless.
 */
async function backfillClassifications(
  classify: ClassifyFn,
  policy: FilterPolicy,
  reserve: number,
  deadlineMs: number,
  freshCutoff: Date,
): Promise<number> {
  const db = getDb();
  let count = 0;
  // Hard guard against re-selecting a job within one run (a per-job API
  // failure leaves the row matching the query); newest-first otherwise.
  const attempted = new Set<string>();

  while (Date.now() < deadlineMs) {
    const usage = await getUsageThisWeek();
    if (usage.classifier.remaining <= reserve) break;

    const conditions = [
      // Only passed jobs benefit (§6 goal: "no permanently unscored PASSED
      // jobs"). For title_mismatch / wrong_type / hard_excluded jobs the
      // outcome is decided before location is even checked, so re-resolving
      // eligibility can never change it — re-classifying them is pure waste
      // that would burn the classifier cap that funnel-relevant jobs need.
      eq(jobs.filterOutcome, "passed"),
      eq(jobs.locationEligibility, "unknown"),
      sql`${jobs.normalizationRule} like '%classifier_unavailable%'`,
      // Within the ingest-age ceiling (§5.6): a stale posting will never be
      // notified, so resolving its eligibility is wasted classifier budget.
      gte(sql`coalesce(${jobs.postedAt}, ${jobs.firstSeenAt})`, freshCutoff),
    ];
    if (attempted.size > 0) conditions.push(notInArray(jobs.id, [...attempted]));

    const [job] = await db
      .select()
      .from(jobs)
      .where(and(...conditions))
      .orderBy(desc(jobs.firstSeenAt))
      .limit(1);

    if (!job) break;
    attempted.add(job.id);

    const normalization = await normalizeJob(
      {
        title: job.title,
        locations: job.locations,
        descriptionHtml: job.descriptionHtml,
        workplaceType: job.workplaceType,
      },
      policy,
      classify,
    );

    if (!normalization.classifierUsed) {
      // The classifier did not actually run: cap hit mid-call, or a hard API
      // failure for this job. If headroom is now exhausted, stop; otherwise it
      // was a per-job failure — the row stays a target (it's in `attempted`,
      // so we won't reselect it this run) and we move on.
      const after = await getUsageThisWeek();
      if (after.classifier.remaining <= reserve) break;
      continue;
    }

    // Classifier ran. If it was still low-confidence (rule keeps the
    // classifier_unavailable tag, eligibility likely still 'unknown'), retag
    // so the job drops out of the target set — re-running won't resolve a
    // genuinely ambiguous posting, and we won't re-spend on it every run.
    const rule = normalization.rule.includes("classifier_unavailable")
      ? normalization.rule.replace("classifier_unavailable", "classifier_low_confidence")
      : normalization.rule;

    const filter = applyFilter(
      {
        title: job.title,
        employmentType: job.employmentType,
        locationEligibility: normalization.locationEligibility,
      },
      policy,
    );

    await db
      .update(jobs)
      .set({
        workplaceType: normalization.workplaceType,
        locationEligibility: normalization.locationEligibility,
        normalizationMethod: normalization.method,
        normalizationConfidence: normalization.confidence,
        normalizationRule: rule,
        filterOutcome: filter.outcome,
        filterFlags: filter.flags,
      })
      .where(eq(jobs.id, job.id));

    count += 1;
  }

  return count;
}
