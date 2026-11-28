/**
 * Polling cadence + failure backoff (docs/history/DESIGN.md §8, generalized in DESIGN-V2
 * §4.2). Shared by companies (board polling) and feed sources, so both back
 * off identically. Pure functions, no I/O — extracted from pipeline.ts so the
 * feed orchestrator can reuse them without a circular import.
 */

export const TIER_INTERVAL_MINUTES = { A: 10, B: 60, W: 240 } as const;
export const BACKOFF_MULTIPLIER = 4; // consecutiveFailures ≥ 3 → 4× interval (§8)
export const BACKOFF_FAILURES = 3;
export const FLAGGED_FAILURES = 10; // ≥ 10 → surfaced in ops, retried daily

/**
 * Failure-backoff interval for any cadenced resource — companies AND feed
 * sources. Given a base interval: ≥10 consecutive failures → daily, ≥3 → 4×,
 * else the base.
 */
export function effectiveInterval(baseMinutes: number, consecutiveFailures: number): number {
  if (consecutiveFailures >= FLAGGED_FAILURES) return 24 * 60; // daily
  if (consecutiveFailures >= BACKOFF_FAILURES) return baseMinutes * BACKOFF_MULTIPLIER;
  return baseMinutes;
}

/** Is a cadenced resource due, given its base interval and last-run time? */
export function isDueAt(
  baseMinutes: number,
  consecutiveFailures: number,
  lastAt: Date | null,
  now: Date,
): boolean {
  if (!lastAt) return true;
  const intervalMs = effectiveInterval(baseMinutes, consecutiveFailures) * 60 * 1000;
  return now.getTime() - lastAt.getTime() >= intervalMs;
}

/** Effective poll interval in minutes for a company, with failure backoff applied. */
export function effectiveIntervalMinutes(company: {
  tier: keyof typeof TIER_INTERVAL_MINUTES;
  consecutiveFailures: number;
}): number {
  return effectiveInterval(TIER_INTERVAL_MINUTES[company.tier], company.consecutiveFailures);
}

export function isDue(
  company: {
    tier: keyof typeof TIER_INTERVAL_MINUTES;
    consecutiveFailures: number;
    lastPolledAt: Date | null;
  },
  now: Date,
): boolean {
  return isDueAt(
    TIER_INTERVAL_MINUTES[company.tier],
    company.consecutiveFailures,
    company.lastPolledAt,
    now,
  );
}
