import { and, eq, gte, isNotNull, sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import { companies, jobs, notifications, pollRuns } from "@/db/schema";
import { getFreshnessPolicy, getPollSchedule, readSetting, SETTING_KEYS } from "./settings";
import { z } from "zod";
import { TIER_INTERVAL_MINUTES } from "./pipeline";
import { countOpenSlots, minutesSinceWindowOpened, pollWindowState } from "./poll-schedule";
import { getCostReport } from "@/llm/caps";

/**
 * Daily system check (operator-requested telemetry): the minimal set of
 * assertions that, when green, mean "the system is genuinely hunting even
 * if no alerts arrived today". Evaluated over a 24h window; consumed by
 * the daily Slack heartbeat and the Ops page.
 */

const WINDOW_HOURS = 24;

/**
 * Severity thresholds. RED means "the system is not hunting" — sustained
 * outage signals only; an isolated late/missed tick or a single stuck
 * company never reaches red. ORANGE means "degraded, worth a glance".
 *
 * The every-10-minutes cron implies 144 runs/day.
 */
const THRESHOLDS = {
  red: {
    minRuns: 100, // lost >30% of the day
    maxGapMinutes: 60, // a full hour of silence
    maxErrorRate: 0.5,
    // Digest runs every ~30m in-window, every day, so the normal max gap is the
    // ~12h overnight window. >2 days of silence means the digest cron is dead.
    maxDigestAgeHours: 50,
  },
  orange: {
    minRuns: 120, // a handful of missed ticks
    maxGapMinutes: TIER_INTERVAL_MINUTES.A * 3, // 30m = ~2 consecutive misses
    maxErrorRate: 0.25,
    // Silent past a full open window + overnight (normal max gap is ~12h).
    maxDigestAgeHours: 26,
  },
} as const;

export interface DailyCheckStats {
  runs: number;
  maxGapMinutes: number;
  companiesPolled: number;
  jobsSeen: number;
  jobsNew: number;
  enriched: number;
  classified: number;
  escalated: number;
  digested: number;
  failingCompanies: number;
  costThisWeekUsd: number;
  costMonthUsd: number;
  /** Postings dropped by the freshness gate in the window (DESIGN-V2 §5.6) — the gate working. */
  staleGated: number;
  /** Effective posting age of the OLDEST instant alert in the window, in hours (null = no alerts). */
  oldestAlertAgeHours: number | null;
}

export type DailyCheckStatus = "green" | "orange" | "red";

export interface DailyCheckResult {
  status: DailyCheckStatus;
  /** System-not-hunting failures. */
  redIssues: string[];
  /** Degraded-but-functioning warnings. */
  orangeIssues: string[];
  stats: DailyCheckStats;
  /** True when polling is intentionally paused now (off-hours / weekend). */
  pollingPaused: boolean;
}

interface RunSlice {
  startedAt: Date;
  finishedAt: Date | null;
  companiesPolled: number;
  jobsSeen: number;
  jobsNew: number;
  llmCallsClassifier: number;
  llmCallsEnrichment: number;
  errors: number;
}

/** Pure evaluation — unit-testable without a database. */
export function evaluateDailyCheck(input: {
  runs: RunSlice[];
  now: Date;
  lastDigestRunAt: Date | null;
  escalated: number;
  digested: number;
  failingCompanies: number;
  costThisWeekUsd: number;
  costMonthUsd: number;
  /** Instant-alert freshness ceiling (hours) from the freshness policy. Default 24. */
  instantMaxAgeHours?: number;
  /** Postings the freshness gate dropped as stale in the window. Default 0. */
  staleGated?: number;
  /** Oldest instant alert's effective posting age (hours) in the window; null = none. */
  oldestAlertAgeHours?: number | null;
  /** 10-min poll slots expected in the last 24h under the schedule (0 = fully closed). */
  expectedSlots: number;
  /** Currently inside an open window that has been open long enough to have polled. */
  pollingSettledOpen: boolean;
  /** Currently outside the polling window (off-hours / weekend) — polling paused. */
  pollingPaused: boolean;
}): DailyCheckResult {
  const redIssues: string[] = [];
  const orangeIssues: string[] = [];
  const { runs, now } = input;
  const ordered = [...runs].sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());

  // Cadence: enough runs, no big gaps (including the gap from the last run
  // to now — a cron that died an hour ago must fail today's check).
  let maxGapMinutes = 0;
  for (let i = 1; i < ordered.length; i += 1) {
    const gap = (ordered[i].startedAt.getTime() - ordered[i - 1].startedAt.getTime()) / 60_000;
    maxGapMinutes = Math.max(maxGapMinutes, gap);
  }
  if (ordered.length > 0) {
    const tail = (now.getTime() - ordered[ordered.length - 1].startedAt.getTime()) / 60_000;
    maxGapMinutes = Math.max(maxGapMinutes, tail);
  }

  // Cadence is judged against the slots EXPECTED under the schedule (business
  // hours + weekdays), not a flat 144/day — otherwise a windowed schedule
  // would always read as "lost >30% of the day".
  if (input.expectedSlots > 0) {
    if (ordered.length < input.expectedSlots * 0.7) {
      redIssues.push(`only ${ordered.length}/${input.expectedSlots} expected poll runs in 24h`);
    } else if (ordered.length < input.expectedSlots * 0.85) {
      orangeIssues.push(`${ordered.length}/${input.expectedSlots} expected poll runs in 24h`);
    }
  }
  // Liveness: only while the window is open AND has been open long enough to
  // have produced a run (so a just-reopened Monday morning isn't flagged). A
  // dead cron during business hours shows up as a stale last-poll here. Gaps
  // that span closed windows (overnight, weekends) are expected and ignored.
  if (input.pollingSettledOpen) {
    const tailGap =
      ordered.length > 0
        ? (now.getTime() - ordered[ordered.length - 1].startedAt.getTime()) / 60_000
        : Infinity;
    if (tailGap > THRESHOLDS.red.maxGapMinutes) {
      redIssues.push(
        ordered.length === 0
          ? "no poll runs while the polling window is open — cron appears dead"
          : `polling silent ${Math.round(tailGap)}m during open hours`,
      );
    } else if (tailGap > THRESHOLDS.orange.maxGapMinutes) {
      orangeIssues.push(`polling gap ${Math.round(tailGap)}m during open hours`);
    }
  }

  const unfinished = ordered.filter(
    (r) => !r.finishedAt && now.getTime() - r.startedAt.getTime() > 15 * 60_000,
  ).length;
  if (unfinished > 0) orangeIssues.push(`${unfinished} poll run(s) never finished`);

  const attempts = ordered.reduce((s, r) => s + r.companiesPolled + r.errors, 0);
  const errors = ordered.reduce((s, r) => s + r.errors, 0);
  const errorRate = attempts > 0 ? errors / attempts : 0;
  if (errorRate > THRESHOLDS.red.maxErrorRate) {
    redIssues.push(`company error rate ${Math.round(errorRate * 100)}% over 24h`);
  } else if (errorRate > THRESHOLDS.orange.maxErrorRate) {
    orangeIssues.push(`company error rate ${Math.round(errorRate * 100)}% over 24h`);
  }

  const digestAgeHours = input.lastDigestRunAt
    ? (now.getTime() - input.lastDigestRunAt.getTime()) / 3_600_000
    : Infinity;
  if (digestAgeHours > THRESHOLDS.red.maxDigestAgeHours) {
    redIssues.push(
      input.lastDigestRunAt
        ? `digest cron silent ${Math.round(digestAgeHours)}h`
        : "digest cron has never run",
    );
  } else if (digestAgeHours > THRESHOLDS.orange.maxDigestAgeHours) {
    orangeIssues.push(`digest cron last ran ${Math.round(digestAgeHours)}h ago`);
  }

  if (input.failingCompanies > 0) {
    orangeIssues.push(`${input.failingCompanies} company(ies) stuck at ≥10 consecutive failures`);
  }

  // Freshness regression guard (DESIGN-V2 §5.6). The gate guarantees instant
  // alerts are fresh by construction, so an instant alert whose posting is
  // older than the instant ceiling (+1h margin for poll/clock skew) means the
  // gate was bypassed — the exact failure mode it exists to prevent, surfacing
  // again. Orange, not red: the system is still hunting, but a watcher should
  // look immediately.
  const instantMaxAgeHours = input.instantMaxAgeHours ?? 24;
  const oldestAlertAgeHours = input.oldestAlertAgeHours ?? null;
  if (oldestAlertAgeHours !== null && oldestAlertAgeHours > instantMaxAgeHours + 1) {
    orangeIssues.push(
      `freshness regression: an instant alert was ~${Math.round(oldestAlertAgeHours)}h old (instant ceiling ${instantMaxAgeHours}h) — the staleness gate may be bypassed`,
    );
  }

  return {
    status: redIssues.length > 0 ? "red" : orangeIssues.length > 0 ? "orange" : "green",
    redIssues,
    orangeIssues,
    stats: {
      runs: ordered.length,
      maxGapMinutes: Math.round(maxGapMinutes * 10) / 10,
      companiesPolled: ordered.reduce((s, r) => s + r.companiesPolled, 0),
      jobsSeen: ordered.reduce((s, r) => s + r.jobsSeen, 0),
      jobsNew: ordered.reduce((s, r) => s + r.jobsNew, 0),
      enriched: ordered.reduce((s, r) => s + r.llmCallsEnrichment, 0),
      classified: ordered.reduce((s, r) => s + r.llmCallsClassifier, 0),
      escalated: input.escalated,
      digested: input.digested,
      failingCompanies: input.failingCompanies,
      costThisWeekUsd: input.costThisWeekUsd,
      costMonthUsd: input.costMonthUsd,
      staleGated: input.staleGated ?? 0,
      oldestAlertAgeHours:
        oldestAlertAgeHours === null ? null : Math.round(oldestAlertAgeHours * 10) / 10,
    },
    pollingPaused: input.pollingPaused,
  };
}

export async function runDailyCheck(now = new Date()): Promise<DailyCheckResult> {
  const db = getDb();
  const since = new Date(now.getTime() - WINDOW_HOURS * 3_600_000);

  // Schedule-aware cadence: don't flag the cron as dead when it's intentionally
  // paused (off-hours / weekend), and judge run-count against the slots the
  // window actually expects.
  const schedule = await getPollSchedule();
  const windowOpen = pollWindowState(schedule, now).open;
  const sinceOpen = minutesSinceWindowOpened(schedule, now);
  const pollingSettledOpen =
    windowOpen && (sinceOpen ?? 0) >= THRESHOLDS.orange.maxGapMinutes;
  const expectedSlots = countOpenSlots(schedule, since, now);

  const runRows = await db
    .select()
    .from(pollRuns)
    .where(gte(pollRuns.startedAt, since));

  const [escalatedRow] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(notifications)
    .where(
      and(eq(notifications.type, "instant"), isNotNull(notifications.sentAt), gte(notifications.sentAt, since)),
    );
  const [digestedRow] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(notifications)
    .where(
      and(eq(notifications.type, "digest"), isNotNull(notifications.sentAt), gte(notifications.sentAt, since)),
    );
  const [failingRow] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(companies)
    .where(and(eq(companies.status, "active"), gte(companies.consecutiveFailures, 10)));

  // Freshness telemetry (DESIGN-V2 §5.6): how stale was the OLDEST instant alert
  // (regression signal), and how many postings the gate dropped as stale (the
  // gate visibly working). Both read from existing columns — no new schema.
  const freshness = await getFreshnessPolicy();
  const [alertAgeRow] = await db
    .select({
      maxAgeSeconds: sql<
        number | null
      >`max(extract(epoch from (${notifications.sentAt} - coalesce(${jobs.postedAt}, ${jobs.firstSeenAt}))))`,
    })
    .from(notifications)
    .innerJoin(jobs, eq(jobs.id, notifications.jobId))
    .where(
      and(
        eq(notifications.type, "instant"),
        isNotNull(notifications.sentAt),
        gte(notifications.sentAt, since),
      ),
    );
  const oldestAlertAgeHours =
    alertAgeRow?.maxAgeSeconds != null ? alertAgeRow.maxAgeSeconds / 3600 : null;
  const [staleRow] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(jobs)
    .where(and(eq(jobs.filterOutcome, "stale"), gte(jobs.firstSeenAt, since)));

  const lastDigestRun = await readSetting(
    SETTING_KEYS.lastDigestRunAt,
    z.iso.datetime({ offset: true }),
  );
  const cost = await getCostReport(now);

  return evaluateDailyCheck({
    runs: runRows.map((r) => ({
      startedAt: r.startedAt,
      finishedAt: r.finishedAt,
      companiesPolled: r.companiesPolled,
      jobsSeen: r.jobsSeen,
      jobsNew: r.jobsNew,
      llmCallsClassifier: r.llmCallsClassifier,
      llmCallsEnrichment: r.llmCallsEnrichment,
      errors: r.errors.length,
    })),
    now,
    lastDigestRunAt: lastDigestRun ? new Date(lastDigestRun) : null,
    escalated: escalatedRow?.n ?? 0,
    digested: digestedRow?.n ?? 0,
    failingCompanies: failingRow?.n ?? 0,
    costThisWeekUsd: cost.thisWeekTotalUsd,
    costMonthUsd: cost.monthTotalUsd,
    instantMaxAgeHours: freshness.instantMaxAgeHours,
    staleGated: staleRow?.n ?? 0,
    oldestAlertAgeHours,
    expectedSlots,
    pollingSettledOpen,
    pollingPaused: !windowOpen,
  });
}
