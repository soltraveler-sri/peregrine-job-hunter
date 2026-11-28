import { and, eq, gt, gte, inArray, isNull, or } from "drizzle-orm";
import { getDb } from "@/db/client";
import { companies, enrichments, jobs, notifications, type FILTER_OUTCOMES } from "@/db/schema";
import { getFilterPolicy, getTimezone, getTracks, readSetting, SETTING_KEYS, writeSetting } from "@/core/settings";
import type { FilterPolicy } from "@/core/types";
import { z } from "zod";
import { buildDigestGateLine } from "@/core/scoring-gates";
import { buildDigestMessages, type DigestItem, type SlackMessage, type SuppressedSummary } from "./blocks";
import {
  collectIndustryGateCount,
  collectWideNetStats,
  formatWideNetLine,
  WIDE_NET_REPORT_DAYS,
  WIDE_NET_REPORT_LAST_KEY,
  WIDE_NET_REPORT_STARTED_KEY,
  wideNetReportDue,
} from "./wide-net-report";
import { dashboardBaseUrl, resolveSlackTransport, sendViaTransport } from "./slack";

/**
 * Digest (docs/history/DESIGN.md §8-9): collect digest-routed jobs not yet notified, send
 * ONE grouped message (score desc), mark them digested. Runs on a frequent
 * intraday cadence (every ~30m inside the polling window) so digest-band jobs
 * land within ~an hour of posting rather than waiting for a once-a-day sweep.
 * Empty digest → no message. The (jobId, 'digest') unique constraint plus
 * claim-then-send ordering makes overlapping runs safe; a failed send
 * leaves rows unsent (retried next digest) and jobs un-flipped.
 */

export interface DigestSummary {
  candidates: number;
  sent: number;
  skipped: "empty" | "not_configured" | null;
  webhookStatus?: number;
  error?: string;
}

/**
 * What the gates and the deterministic filters removed since the last digest,
 * counted by reason.
 *
 * Gates-first scoring silences a lot, which is the intent, but a filter
 * nobody can see is a filter nobody can correct, so the digest ends with one
 * line naming what went and why. Rows are counted, never listed: the
 * dashboard is where they are read. Every stored outcome is counted (outside
 * the title net, held for a body, stale, wrong type, ineligible location),
 * and the week's most frequent titles outside the net are named so a missed
 * lane shows up.
 */
export const FILTERED_OUTCOME_LABELS: Record<string, string> = {
  title_mismatch: "outside the title net",
  awaiting_description: "awaiting a body",
  stale: "stale",
  wrong_type: "wrong employment type",
  ineligible_location: "ineligible location",
};

export const TOP_TITLE_MISMATCH_DAYS = 7;

/**
 * The lowest score counted as "held under the bar": one below the digest
 * floor (never below 1). A posting at or above it that routed nowhere was a
 * near miss, counted here rather than listed so the bar is visible without
 * the noise.
 */
export function heldUnderBarFloor(policy: Pick<FilterPolicy, "routing">): number {
  return Math.max(1, policy.routing.digestMin - 1);
}

/** Near misses since `since`: scored at or above `floor` and routed nowhere. */
export async function heldUnderBarSince(since: Date, floor: number): Promise<number> {
  const rows = await getDb()
    .select({ score: enrichments.score })
    .from(jobs)
    .innerJoin(enrichments, eq(enrichments.jobId, jobs.id))
    .where(and(gt(jobs.firstSeenAt, since), eq(jobs.route, "none"), gte(enrichments.score, floor)));
  return rows.length;
}

/** The footer line for `heldUnderBarSince`, or null when nothing was held. Pure. */
export function heldUnderBarLine(count: number, policy: Pick<FilterPolicy, "routing">): string | null {
  if (count <= 0) return null;
  const { digestMin, strictDigestMin } = policy.routing;
  const strict =
    strictDigestMin !== undefined && strictDigestMin > digestMin ? `, ${strictDigestMin} outside the core titles` : "";
  return `${count} scored ${heldUnderBarFloor(policy)} or more and stayed under the Slack bar (the digest needs ${digestMin}${strict}). They are on the dashboard.`;
}

export async function suppressedSince(since: Date, now: Date = new Date()): Promise<SuppressedSummary> {
  const db = getDb();
  const filteredOutcomes = Object.keys(FILTERED_OUTCOME_LABELS) as Array<(typeof FILTER_OUTCOMES)[number]>;
  const rows = await db
    .select({
      route: jobs.route,
      filterOutcome: jobs.filterOutcome,
      filterFlags: jobs.filterFlags,
      verdict: enrichments.verdict,
    })
    .from(jobs)
    .leftJoin(enrichments, eq(enrichments.jobId, jobs.id))
    .where(
      and(
        gt(jobs.firstSeenAt, since),
        or(
          eq(jobs.route, "none"),
          inArray(jobs.filterOutcome, [
            "hard_excluded",
            "blocked_company",
            "duplicate",
            "ic_prescreen_dropped",
            ...filteredOutcomes,
          ]),
        ),
      ),
    );

  const counts = new Map<string, number>();
  const filtered = new Map<string, number>();
  for (const row of rows) {
    const label = row.filterOutcome ? FILTERED_OUTCOME_LABELS[row.filterOutcome] : undefined;
    if (label && row.route !== "none") filtered.set(label, (filtered.get(label) ?? 0) + 1);
    else counts.set(suppressionReason(row), (counts.get(suppressionReason(row)) ?? 0) + 1);
  }
  const byReason = [...counts.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));

  const weekStart = new Date(now.getTime() - TOP_TITLE_MISMATCH_DAYS * 86_400_000);
  const mismatches = await db
    .select({ title: jobs.title })
    .from(jobs)
    .where(and(gt(jobs.firstSeenAt, weekStart), eq(jobs.filterOutcome, "title_mismatch")));
  return {
    total: rows.length,
    byReason,
    filtered: Object.values(FILTERED_OUTCOME_LABELS)
      .map((reason) => ({ reason, count: filtered.get(reason) ?? 0 }))
      .filter((entry) => entry.count > 0),
    topTitleMismatches: topTitles(mismatches.map((row) => row.title)),
  };
}

/** The most frequent titles (case-folded), most frequent first. */
export function topTitles(titles: string[], limit = 5): Array<{ title: string; count: number }> {
  const counts = new Map<string, { title: string; count: number }>();
  for (const title of titles) {
    const key = title.trim().toLowerCase().replace(/\s+/g, " ");
    const entry = counts.get(key) ?? { title: title.trim(), count: 0 };
    entry.count += 1;
    counts.set(key, entry);
  }
  return [...counts.values()].sort((a, b) => b.count - a.count || a.title.localeCompare(b.title)).slice(0, limit);
}

function suppressionReason(row: {
  route: string | null;
  filterOutcome: string | null;
  filterFlags?: string[] | null;
  verdict: unknown;
}): string {
  if (row.filterOutcome === "blocked_company") {
    // Which rule blocked it: a named employer, or an employer type.
    const tagged = (row.filterFlags ?? []).find((flag) => flag.startsWith("blocked:"));
    return tagged ? tagged.slice("blocked:".length) : "blocked employer";
  }
  if (row.filterOutcome === "duplicate") return "duplicate requisition";
  if (row.filterOutcome === "ic_prescreen_dropped") {
    const tagged = (row.filterFlags ?? []).find((flag) => flag.startsWith("ic_prescreen:"));
    return `body prescreen (${tagged ? tagged.slice("ic_prescreen:".length) : "body"})`;
  }
  if (row.filterOutcome === "hard_excluded") return "excluded title";
  const caps = (row.verdict as { caps?: Array<{ reason?: string }> } | null)?.caps;
  const reason = caps?.[0]?.reason;
  return reason ? reason : "low fit";
}

export async function runDigest(): Promise<DigestSummary> {
  const db = getDb();

  // The PREVIOUS marker is the window for the suppressed count, so read it
  // before overwriting it. A missing marker falls back to 24 hours, which is
  // the widest window a digest cadence of ~30 minutes could ever need.
  const previousRunAt = await readSetting(
    SETTING_KEYS.lastDigestRunAt,
    z.iso.datetime({ offset: true }),
  );
  const since = previousRunAt
    ? new Date(previousRunAt)
    : new Date(Date.now() - 24 * 60 * 60 * 1000);

  // Liveness marker for the daily check — written even when the digest is
  // empty, so "the digest cron is running" is observable independent of
  // whether anything was sent.
  await writeSetting(
    SETTING_KEYS.lastDigestRunAt,
    z.iso.datetime({ offset: true }),
    new Date().toISOString(),
  );

  const candidates = await db
    .select({
      jobId: jobs.id,
      title: jobs.title,
      applyUrl: jobs.applyUrl,
      locationEligibility: jobs.locationEligibility,
      postedAt: jobs.postedAt,
      firstSeenAt: jobs.firstSeenAt,
      compMin: jobs.compMin,
      compMax: jobs.compMax,
      compCurrency: jobs.compCurrency,
      compPeriod: jobs.compPeriod,
      companyName: companies.name,
      score: enrichments.score,
      modelScore: enrichments.modelScore,
      track: enrichments.track,
      verdict: enrichments.verdict,
      flags: enrichments.flags,
    })
    .from(jobs)
    .innerJoin(companies, eq(companies.id, jobs.companyId))
    .leftJoin(enrichments, eq(enrichments.jobId, jobs.id))
    .where(and(eq(jobs.route, "digest"), eq(jobs.status, "new")));

  if (candidates.length === 0) return { candidates: 0, sent: 0, skipped: "empty" };
  const transport = await resolveSlackTransport();
  if (transport.mode === "none") {
    return { candidates: candidates.length, sent: 0, skipped: "not_configured" };
  }

  // Claim rows first; jobs already claimed by a concurrent run drop out.
  for (const candidate of candidates) {
    await db
      .insert(notifications)
      .values({ jobId: candidate.jobId, channel: "slack", type: "digest" })
      .onConflictDoNothing();
  }
  const claimed = await db
    .select({ id: notifications.id, jobId: notifications.jobId })
    .from(notifications)
    .where(
      and(
        inArray(
          notifications.jobId,
          candidates.map((c) => c.jobId),
        ),
        eq(notifications.type, "digest"),
        isNull(notifications.sentAt),
      ),
    );
  if (claimed.length === 0) return { candidates: candidates.length, sent: 0, skipped: "empty" };

  const claimedIds = new Set(claimed.map((row) => row.jobId));
  const items: DigestItem[] = candidates
    .filter((c) => claimedIds.has(c.jobId))
    .map((c) => ({
      jobId: c.jobId,
      title: c.title,
      companyName: c.companyName,
      score: c.score,
      locationEligibility: c.locationEligibility,
      // An aggregator copy vouched for by the employer's board links to the
      // board's own posting.
      applyUrl: (c.verdict as { boardApplyUrl?: string } | null)?.boardApplyUrl ?? c.applyUrl,
      postedAt: c.postedAt,
      firstSeenAt: c.firstSeenAt,
      flags: c.flags,
      compMin: c.compMin,
      compMax: c.compMax,
      compCurrency: c.compCurrency,
      compPeriod: c.compPeriod,
      track: c.track,
      modelScore: c.modelScore,
      // The tightest ceiling that fired, so a mid-band digest line says WHY it
      // is mid-band without carrying a whole rationale.
      capReason:
        (c.verdict as { caps?: Array<{ reason?: string }> } | null)?.caps?.[0]?.reason ?? null,
      gateLine: buildDigestGateLine(c.verdict),
    }));

  const timezone = await getTimezone();
  const suppressed = await suppressedSince(since);

  // The weekly trial-terms line, for the month after trial terms are set.
  const now = new Date();
  const policy = await getFilterPolicy().catch(() => null);
  const [reportStartedAt, reportLastAt] = await Promise.all([
    readSetting(WIDE_NET_REPORT_STARTED_KEY, z.iso.datetime({ offset: true })),
    readSetting(WIDE_NET_REPORT_LAST_KEY, z.iso.datetime({ offset: true })),
  ]);
  const reportDue = wideNetReportDue(
    now,
    reportStartedAt ? new Date(reportStartedAt) : null,
    reportLastAt ? new Date(reportLastAt) : null,
  );
  const footerLines = reportDue
    ? [
        formatWideNetLine(
          await collectWideNetStats(new Date(now.getTime() - WIDE_NET_REPORT_DAYS * 86_400_000), now),
          WIDE_NET_REPORT_DAYS,
          await collectIndustryGateCount(now),
        ),
      ]
    : [];

  if (policy) {
    const held = await heldUnderBarSince(since, heldUnderBarFloor(policy)).catch(() => 0);
    const heldLine = heldUnderBarLine(held, policy);
    if (heldLine) footerLines.push(heldLine);
  }

  const messages = buildDigestMessages(items, {
    dashboardBaseUrl: dashboardBaseUrl(),
    timezone,
    suppressed,
    footerLines,
    tracks: await getTracks(),
  });

  // Parts go out in order; a failed part stops the run and the rows stay
  // unsent, so the next digest retries (an earlier part may then repeat).
  let result = { ok: true } as Awaited<ReturnType<typeof sendViaTransport>>;
  for (const part of messages) {
    result = await sendViaTransport(part, transport);
    if (!result.ok) break;
  }
  const message: SlackMessage = messages.length === 1 ? messages[0] : { text: messages[0].text, blocks: messages.flatMap((m) => m.blocks) };
  if (!result.ok) {
    // Rows stay unsent → retried on the next digest; jobs stay `new`.
    console.error(JSON.stringify({ at: "runDigest", status: result.status }));
    return {
      candidates: candidates.length,
      sent: 0,
      skipped: null,
      webhookStatus: result.status,
      error: result.error,
    };
  }

  const sentAt = new Date();
  if (reportDue) {
    await writeSetting(WIDE_NET_REPORT_LAST_KEY, z.iso.datetime({ offset: true }), sentAt.toISOString());
  }
  await db
    .update(notifications)
    .set({ sentAt, payload: { message } })
    .where(
      inArray(
        notifications.id,
        claimed.map((row) => row.id),
      ),
    );
  await db
    .update(jobs)
    .set({ status: "digested", statusChangedAt: sentAt })
    .where(
      and(
        inArray(jobs.id, [...claimedIds]),
        eq(jobs.status, "new"),
      ),
    );

  return { candidates: candidates.length, sent: items.length, skipped: null, webhookStatus: result.status };
}
