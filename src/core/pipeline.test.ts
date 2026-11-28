import { describe, expect, it } from "vitest";
import {
  effectiveInterval,
  effectiveIntervalMinutes,
  isBoardGoneError,
  isDue,
  isDueAt,
  isUnpollableActiveBoard,
  OVERLAP_GUARD_MS,
  STALE_RUN_MS,
} from "./pipeline";
import { AdapterHttpError } from "@/adapters/http";

const now = new Date("2026-06-11T12:00:00Z");
const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000);

describe("due selection (§8)", () => {
  it("tier A polls every 10 minutes, tier B hourly", () => {
    expect(effectiveIntervalMinutes({ tier: "A", consecutiveFailures: 0 })).toBe(10);
    expect(effectiveIntervalMinutes({ tier: "B", consecutiveFailures: 0 })).toBe(60);
  });

  it("never-polled companies are always due", () => {
    expect(isDue({ tier: "B", consecutiveFailures: 0, lastPolledAt: null }, now)).toBe(true);
  });

  it("tier A: due at 10+ minutes, not before", () => {
    expect(isDue({ tier: "A", consecutiveFailures: 0, lastPolledAt: minutesAgo(9) }, now)).toBe(false);
    expect(isDue({ tier: "A", consecutiveFailures: 0, lastPolledAt: minutesAgo(10) }, now)).toBe(true);
  });

  it("tier B: not due at 20 minutes (tier-skip proof)", () => {
    expect(isDue({ tier: "B", consecutiveFailures: 0, lastPolledAt: minutesAgo(20) }, now)).toBe(false);
    expect(isDue({ tier: "B", consecutiveFailures: 0, lastPolledAt: minutesAgo(60) }, now)).toBe(true);
  });

  it("backoff: ≥3 consecutive failures → 4× interval", () => {
    expect(effectiveIntervalMinutes({ tier: "A", consecutiveFailures: 3 })).toBe(40);
    expect(isDue({ tier: "A", consecutiveFailures: 3, lastPolledAt: minutesAgo(20) }, now)).toBe(false);
    expect(isDue({ tier: "A", consecutiveFailures: 3, lastPolledAt: minutesAgo(40) }, now)).toBe(true);
  });

  it("≥10 consecutive failures → retried daily", () => {
    expect(effectiveIntervalMinutes({ tier: "A", consecutiveFailures: 10 })).toBe(1440);
    expect(
      isDue({ tier: "A", consecutiveFailures: 12, lastPolledAt: minutesAgo(60 * 23) }, now),
    ).toBe(false);
    expect(
      isDue({ tier: "A", consecutiveFailures: 12, lastPolledAt: minutesAgo(60 * 24) }, now),
    ).toBe(true);
  });
});

describe("generalized backoff (DESIGN-V2 §4.2 — shared by feed sources)", () => {
  // feed_sources default to a 120-minute base interval; the same 4×/daily
  // backoff thresholds apply.
  it("returns the base interval with no failures", () => {
    expect(effectiveInterval(120, 0)).toBe(120);
    expect(effectiveInterval(240, 2)).toBe(240); // below the backoff threshold
  });

  it("≥3 failures → 4× the base interval", () => {
    expect(effectiveInterval(120, 3)).toBe(480);
    expect(effectiveInterval(60, 9)).toBe(240);
  });

  it("≥10 failures → daily regardless of base", () => {
    expect(effectiveInterval(120, 10)).toBe(1440);
    expect(effectiveInterval(15, 25)).toBe(1440);
  });

  it("the company wrappers delegate to it identically", () => {
    expect(effectiveInterval(10, 3)).toBe(effectiveIntervalMinutes({ tier: "A", consecutiveFailures: 3 }));
    expect(effectiveInterval(60, 0)).toBe(effectiveIntervalMinutes({ tier: "B", consecutiveFailures: 0 }));
  });

  it("isDueAt: never-fetched is always due; respects the backed-off interval", () => {
    expect(isDueAt(120, 0, null, now)).toBe(true);
    expect(isDueAt(120, 0, minutesAgo(119), now)).toBe(false);
    expect(isDueAt(120, 0, minutesAgo(120), now)).toBe(true);
    // 3 failures → 4× → due only after 480 minutes
    expect(isDueAt(120, 3, minutesAgo(479), now)).toBe(false);
    expect(isDueAt(120, 3, minutesAgo(480), now)).toBe(true);
  });
});

describe("isBoardGoneError (board-retirement signal)", () => {
  it("is true only for a definitive HTTP 404/410 from an adapter", () => {
    expect(isBoardGoneError(new AdapterHttpError("HTTP 404", 404))).toBe(true);
    expect(isBoardGoneError(new AdapterHttpError("HTTP 410", 410))).toBe(true);
  });

  it("is false for transient/unknown failures that should keep retrying", () => {
    expect(isBoardGoneError(new AdapterHttpError("HTTP 500", 500))).toBe(false);
    expect(isBoardGoneError(new AdapterHttpError("HTTP 429", 429))).toBe(false);
    expect(isBoardGoneError(new AdapterHttpError("fetch failed: timeout", undefined))).toBe(false);
    expect(isBoardGoneError(new Error("response was not valid JSON"))).toBe(false);
    expect(isBoardGoneError("nope")).toBe(false);
  });
});

describe("isUnpollableActiveBoard (active-but-unresolved self-heal signal)", () => {
  it("is true for an active company with no resolved board coordinates", () => {
    // A real production shape: ats_type carried in from the CSV, slug never
    // resolved, then flipped active by the watchlist edit UI.
    expect(isUnpollableActiveBoard({ status: "active", atsType: "smartrecruiters", atsSlug: null })).toBe(true);
    // Empty slug is as unpollable as null.
    expect(isUnpollableActiveBoard({ status: "active", atsType: "greenhouse", atsSlug: "" })).toBe(true);
    // Unknown ATS → no adapter exists, also unpollable.
    expect(isUnpollableActiveBoard({ status: "active", atsType: "unknown", atsSlug: null })).toBe(true);
  });

  it("is false for a pollable active company", () => {
    expect(isUnpollableActiveBoard({ status: "active", atsType: "smartrecruiters", atsSlug: "Northwind" })).toBe(false);
    expect(isUnpollableActiveBoard({ status: "active", atsType: "workday", atsSlug: "tenant/wd5/site" })).toBe(false);
  });

  it("only speaks for active rows — resolve_failed/paused rows are handled by their own machinery", () => {
    // A resolve_failed row already carries a null slug; that is its normal
    // resting state and the background resolver owns it, not the poll.
    expect(isUnpollableActiveBoard({ status: "resolve_failed", atsType: "smartrecruiters", atsSlug: null })).toBe(false);
    expect(isUnpollableActiveBoard({ status: "paused", atsType: "unknown", atsSlug: null })).toBe(false);
    expect(isUnpollableActiveBoard({ status: "discovered", atsType: "unknown", atsSlug: null })).toBe(false);
  });
});

describe("STALE_RUN_MS (orphaned-run reaper threshold)", () => {
  // The poll route's maxDuration is 300s — a live function cannot run longer.
  const POLL_MAX_DURATION_MS = 300_000;
  // daily-check counts a run "never finished" once it is >15m unfinished.
  const DAILY_CHECK_UNFINISHED_MS = 15 * 60_000;
  const CRON_INTERVAL_MS = 10 * 60_000;

  it("sits above maxDuration and the overlap guard, so a live run is never reaped", () => {
    expect(STALE_RUN_MS).toBeGreaterThan(POLL_MAX_DURATION_MS);
    expect(STALE_RUN_MS).toBeGreaterThan(OVERLAP_GUARD_MS);
  });

  it("sits below the cron interval and the daily-check window, so orphans are swept early", () => {
    expect(STALE_RUN_MS).toBeLessThan(CRON_INTERVAL_MS);
    expect(STALE_RUN_MS).toBeLessThan(DAILY_CHECK_UNFINISHED_MS);
  });
});
