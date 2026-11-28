import { and, gt, lte, sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import { enrichments, jobs } from "@/db/schema";

/**
 * Accounting for trial title terms (`title.wideNetTerms` in the filter
 * policy).
 *
 * A broadened title net admits more postings, and each admitted posting costs
 * a model call (and, on TheirStack, a credit). For the month after trial terms
 * are set, the digest carries one line a week saying what they admitted and
 * what came of it, and the dashboard's ops page shows the same figures on
 * demand, so the net is kept or trimmed on evidence rather than guesswork.
 *
 * A posting counts when its filter flags carry `wide_net_title:<term>`, which
 * the filter sets only when a trial term ALONE admitted the title.
 */

/** When the current trial terms were set (written by applyTargeting when they change). */
export const WIDE_NET_REPORT_STARTED_KEY = "wideNetReportStartedAt";
export const WIDE_NET_REPORT_LAST_KEY = "wideNetReportLastSentAt";

export const WIDE_NET_REPORT_DAYS = 7;
export const WIDE_NET_REPORT_MONTH_DAYS = 31;
const DAY_MS = 86_400_000;

export interface WideNetStats {
  /** Postings a trial term alone admitted in the window. */
  admitted: number;
  /** Of those, stored with the legacy body-prescreen outcome (nothing assigns it now). */
  prescreenDropped: number;
  /** Enrichment (judge) calls they consumed. */
  enrichmentCalls: number;
  /** Location-classifier calls they consumed. */
  classifierCalls: number;
  /** TheirStack credits they consumed (one per TheirStack posting returned). */
  theirstackCredits: number;
  /** Scored postings by band. */
  scores: { low: number; mid: number; high: number };
  /** Postings routed instant or digest. */
  reachedSlack: number;
  /** The terms that admitted the most, most first. */
  topTerms: Array<{ term: string; count: number }>;
}

/**
 * Whether this digest should carry the weekly line. Pure: every input is
 * supplied, so the rule is testable at any date without waiting for one.
 */
export function wideNetReportDue(now: Date, startedAt: Date | null, lastSentAt: Date | null): boolean {
  if (!startedAt) return false;
  const age = now.getTime() - startedAt.getTime();
  if (age < WIDE_NET_REPORT_DAYS * DAY_MS || age > (WIDE_NET_REPORT_MONTH_DAYS + WIDE_NET_REPORT_DAYS) * DAY_MS)
    return false;
  return !lastSentAt || now.getTime() - lastSentAt.getTime() >= WIDE_NET_REPORT_DAYS * DAY_MS;
}

export function summarizeWideNet(
  rows: Array<{
    filterOutcome: string | null;
    filterFlags: string[] | null;
    source: string;
    normalizationMethod: string | null;
    route: string | null;
    score: number | null;
    enrichmentModel: string | null;
  }>,
): WideNetStats {
  const stats: WideNetStats = {
    admitted: 0,
    prescreenDropped: 0,
    enrichmentCalls: 0,
    classifierCalls: 0,
    theirstackCredits: 0,
    scores: { low: 0, mid: 0, high: 0 },
    reachedSlack: 0,
    topTerms: [],
  };
  const terms = new Map<string, number>();
  for (const row of rows) {
    const flag = (row.filterFlags ?? []).find((f) => f.startsWith("wide_net_title:"));
    if (!flag) continue;
    stats.admitted += 1;
    const term = flag.slice("wide_net_title:".length);
    terms.set(term, (terms.get(term) ?? 0) + 1);
    if (row.filterOutcome === "ic_prescreen_dropped") stats.prescreenDropped += 1;
    if (row.enrichmentModel) stats.enrichmentCalls += 1;
    if (row.normalizationMethod === "classifier") stats.classifierCalls += 1;
    if (row.source === "theirstack") stats.theirstackCredits += 1;
    if (row.score !== null) {
      if (row.score <= 3) stats.scores.low += 1;
      else if (row.score <= 6) stats.scores.mid += 1;
      else stats.scores.high += 1;
    }
    if (row.route === "instant" || row.route === "digest") stats.reachedSlack += 1;
  }
  stats.topTerms = [...terms.entries()]
    .map(([t, count]) => ({ term: t, count }))
    .sort((a, b) => b.count - a.count || a.term.localeCompare(b.term))
    .slice(0, 3);
  return stats;
}

/**
 * What the general TheirStack pass's industry filter kept out in the window:
 * the same query counted with and without the filter, so whether the filter
 * is worth its blind spots can be decided with data.
 */
export interface IndustryGateCount {
  withGate: number;
  withoutGate: number;
}

export function formatIndustryGateLine(count: IndustryGateCount | null): string {
  if (!count) return "industry filter: count unavailable this week";
  const excluded = Math.max(0, count.withoutGate - count.withGate);
  return `industry filter kept out ${excluded} of ${count.withoutGate} matching remote postings on the general TheirStack pass`;
}

/**
 * The two count requests, from the general pass's stored query: with and
 * without its industry filter (an allow-list or a deny-list). Null when the
 * pass has no industry filter or no title targeting.
 */
export function industryGateCountBodies(
  query: {
    titles?: string[];
    titlePatterns?: string[];
    titleExclude?: string[];
    titleExcludePatterns?: string[];
    countryCodes?: string[];
    industryIds?: number[];
    industryDenyIds?: number[];
  },
  days = WIDE_NET_REPORT_DAYS,
): { gated: Record<string, unknown>; ungated: Record<string, unknown> } | null {
  const gate = query.industryIds?.length
    ? { industry_id_or: query.industryIds }
    : query.industryDenyIds?.length
      ? { industry_id_not: query.industryDenyIds }
      : null;
  if (!gate || !(query.titles?.length || query.titlePatterns?.length)) return null;
  const ungated: Record<string, unknown> = {
    ...(query.titlePatterns?.length ? { job_title_pattern_or: query.titlePatterns } : { job_title_or: query.titles }),
    job_country_code_or: query.countryCodes ?? ["US"],
    posted_at_max_age_days: days,
    remote: true,
    ...(query.titleExclude?.length ? { job_title_not: query.titleExclude } : {}),
    ...(query.titleExcludePatterns?.length ? { job_title_pattern_not: query.titleExcludePatterns } : {}),
  };
  return { gated: { ...ungated, ...gate }, ungated };
}

export function formatWideNetLine(
  stats: WideNetStats,
  days = WIDE_NET_REPORT_DAYS,
  industryGate?: IndustryGateCount | null,
): string {
  const terms = stats.topTerms.map((t) => `${t.term} ${t.count}`).join(", ");
  return [
    `Trial title terms, last ${days} days: ${stats.admitted} admitted`,
    `${stats.enrichmentCalls} model calls, ${stats.classifierCalls} location calls, ${stats.theirstackCredits} TheirStack credits`,
    `scores 1-3: ${stats.scores.low}, 4-6: ${stats.scores.mid}, 7+: ${stats.scores.high}`,
    `${stats.reachedSlack} reached Slack`,
    ...(terms ? [`top terms: ${terms}`] : []),
    ...(industryGate !== undefined ? [formatIndustryGateLine(industryGate)] : []),
  ].join(" · ");
}

/**
 * Count the industry filter's exclusions for the weekly line. Reads the
 * general pass's live query and the API key. Undefined when no industry
 * filter is configured (the line is then left out); null when the count
 * failed, never a throw. A credit spent on the fallback is recorded in the
 * feed ledger.
 */
export async function collectIndustryGateCount(now: Date = new Date()): Promise<IndustryGateCount | null | undefined> {
  try {
    const { getEnv } = await import("@/env");
    const apiKey = getEnv().THEIRSTACK_API_KEY;
    if (!apiKey) return undefined;
    const { feedSources } = await import("@/db/schema");
    const { eq } = await import("drizzle-orm");
    const { THEIRSTACK_GENERAL_DISPLAY_NAME } = await import("@/core/feeds");
    const [row] = await getDb()
      .select({ id: feedSources.id, query: feedSources.query })
      .from(feedSources)
      .where(eq(feedSources.displayName, THEIRSTACK_GENERAL_DISPLAY_NAME))
      .limit(1);
    const bodies = row ? industryGateCountBodies(row.query) : null;
    if (!row || !bodies) return undefined;
    const { countTheirStackJobs } = await import("@/adapters/theirstack");
    const [gated, ungated] = await Promise.all([
      countTheirStackJobs(apiKey, bodies.gated),
      countTheirStackJobs(apiKey, bodies.ungated),
    ]);
    const credits = (gated?.credits ?? 0) + (ungated?.credits ?? 0);
    if (credits > 0) {
      const { recordFeedCredits } = await import("@/core/settings");
      await recordFeedCredits(row.id, credits, now);
    }
    return gated && ungated ? { withGate: gated.total, withoutGate: ungated.total } : null;
  } catch {
    return null;
  }
}

export async function collectWideNetStats(since: Date, until: Date): Promise<WideNetStats> {
  const rows = await getDb()
    .select({
      filterOutcome: jobs.filterOutcome,
      filterFlags: jobs.filterFlags,
      source: jobs.source,
      normalizationMethod: jobs.normalizationMethod,
      route: jobs.route,
      score: enrichments.score,
      enrichmentModel: enrichments.model,
    })
    .from(jobs)
    .leftJoin(enrichments, sql`${enrichments.jobId} = ${jobs.id}`)
    .where(
      and(
        gt(jobs.firstSeenAt, since),
        lte(jobs.firstSeenAt, until),
        sql`exists (select 1 from jsonb_array_elements_text(${jobs.filterFlags}) f where f like 'wide_net_title:%')`,
      ),
    );
  return summarizeWideNet(rows);
}

/** The last week's figures, for the dashboard's ops page. */
export async function collectWideNetStatsLastWeek(now: Date = new Date()): Promise<WideNetStats> {
  return collectWideNetStats(new Date(now.getTime() - WIDE_NET_REPORT_DAYS * DAY_MS), now);
}
