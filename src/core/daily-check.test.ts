import { describe, expect, it } from "vitest";
import { evaluateDailyCheck } from "./daily-check";

const now = new Date("2026-06-13T03:00:00Z");

type RunLike = Parameters<typeof evaluateDailyCheck>[0]["runs"][number];

/** `count` runs every 10 min, the most recent one `tailMin` before now. */
function runsEndingAgo(tailMin: number, count: number, overrides: Partial<RunLike> = {}) {
  return Array.from({ length: count }, (_, i) => {
    const agoMin = tailMin + (count - 1 - i) * 10;
    return {
      startedAt: new Date(now.getTime() - agoMin * 60_000),
      finishedAt: new Date(now.getTime() - agoMin * 60_000 + 30_000),
      companiesPolled: 10,
      jobsSeen: 100,
      jobsNew: 1,
      llmCallsClassifier: 0,
      llmCallsEnrichment: 1,
      errors: 0,
      ...overrides,
    };
  });
}
const runsEvery = (_minutes: number, count: number, overrides: Partial<RunLike> = {}) =>
  runsEndingAgo(10, count, overrides);

// Healthy baseline: window open + settled, full day of expected slots.
const base = {
  now,
  lastDigestRunAt: new Date(now.getTime() - 13 * 3_600_000),
  escalated: 2,
  digested: 5,
  failingCompanies: 0,
  costThisWeekUsd: 0.25,
  costMonthUsd: 4.1,
  expectedSlots: 144,
  pollingSettledOpen: true,
  pollingPaused: false,
};

describe("evaluateDailyCheck — three-tier severity", () => {
  it("green on a healthy day", () => {
    const result = evaluateDailyCheck({ ...base, runs: runsEvery(10, 144) });
    expect(result.status).toBe("green");
    expect(result.redIssues).toEqual([]);
    expect(result.orangeIssues).toEqual([]);
  });

  it("a single missed tick stays GREEN", () => {
    const result = evaluateDailyCheck({ ...base, runs: runsEvery(10, 143) });
    expect(result.status).toBe("green");
  });

  it("run-count is judged against expected slots, not a flat 144", () => {
    // a windowed weekday: 72 expected slots
    const healthy = evaluateDailyCheck({ ...base, expectedSlots: 72, runs: runsEndingAgo(10, 72) });
    expect(healthy.status).toBe("green");

    const orange = evaluateDailyCheck({ ...base, expectedSlots: 72, runs: runsEndingAgo(10, 60) }); // <85%
    expect(orange.status).toBe("orange");
    expect(orange.orangeIssues.join(" ")).toMatch(/expected poll runs/);

    const red = evaluateDailyCheck({ ...base, expectedSlots: 72, runs: runsEndingAgo(10, 49) }); // <70%
    expect(red.status).toBe("red");
  });

  it("RED when polling has been silent for over an hour during open hours", () => {
    const result = evaluateDailyCheck({ ...base, runs: runsEndingAgo(80, 100) }); // last poll 80m ago
    expect(result.status).toBe("red");
    expect(result.redIssues.join(" ")).toMatch(/silent/);
  });

  it("ORANGE on a recent gap (30–60m) during open hours", () => {
    const result = evaluateDailyCheck({ ...base, runs: runsEndingAgo(40, 130) });
    expect(result.status).toBe("orange");
    expect(result.orangeIssues.join(" ")).toMatch(/polling gap/);
    expect(result.redIssues).toEqual([]);
  });

  it("RED when the window is open and settled but zero runs (dead cron)", () => {
    const result = evaluateDailyCheck({ ...base, runs: [] });
    expect(result.status).toBe("red");
    expect(result.redIssues.join(" ")).toMatch(/no poll runs while the polling window is open/);
  });

  it("error rate: 25–50% → orange; >50% → red", () => {
    const orange = evaluateDailyCheck({
      ...base,
      runs: runsEvery(10, 144, { companiesPolled: 6, errors: 3 }), // 33%
    });
    expect(orange.status).toBe("orange");

    const red = evaluateDailyCheck({
      ...base,
      runs: runsEvery(10, 144, { companiesPolled: 2, errors: 6 }), // 75%
    });
    expect(red.status).toBe("red");
  });

  it("digest cron: silent 30h → orange; 60h → red; stuck companies → orange", () => {
    const orange = evaluateDailyCheck({
      ...base,
      runs: runsEvery(10, 144),
      lastDigestRunAt: new Date(now.getTime() - 30 * 3_600_000),
      failingCompanies: 2,
    });
    expect(orange.status).toBe("orange");
    expect(orange.orangeIssues.join(" | ")).toMatch(/digest cron last ran/);
    expect(orange.orangeIssues.join(" | ")).toMatch(/consecutive failures/);

    const red = evaluateDailyCheck({
      ...base,
      runs: runsEvery(10, 144),
      lastDigestRunAt: new Date(now.getTime() - 60 * 3_600_000),
    });
    expect(red.status).toBe("red");
    expect(red.redIssues.join(" ")).toMatch(/digest cron silent/);
  });

  it("unfinished runs are orange, not red", () => {
    const runs = runsEvery(10, 144);
    runs[10] = { ...runs[10], finishedAt: null as unknown as Date };
    const result = evaluateDailyCheck({ ...base, runs: runs as typeof runs });
    expect(result.status).toBe("orange");
    expect(result.orangeIssues.join(" ")).toMatch(/never finished/);
  });
});

describe("evaluateDailyCheck — freshness regression guard (DESIGN-V2 §5.6)", () => {
  const healthy = { ...base, runs: runsEvery(10, 144), instantMaxAgeHours: 24 };

  it("green when the oldest alert is within the instant ceiling", () => {
    const result = evaluateDailyCheck({ ...healthy, oldestAlertAgeHours: 3, staleGated: 40 });
    expect(result.status).toBe("green");
    expect(result.stats.staleGated).toBe(40);
    expect(result.stats.oldestAlertAgeHours).toBe(3);
  });

  it("no alerts in the window → no guard, no stats noise", () => {
    const result = evaluateDailyCheck({ ...healthy, oldestAlertAgeHours: null });
    expect(result.status).toBe("green");
    expect(result.stats.oldestAlertAgeHours).toBeNull();
  });

  it("ORANGE when an instant alert exceeded the ceiling (gate bypassed)", () => {
    const result = evaluateDailyCheck({ ...healthy, oldestAlertAgeHours: 72 });
    expect(result.status).toBe("orange");
    expect(result.orangeIssues.join(" ")).toMatch(/freshness regression/);
  });

  it("allows a 1h margin for poll/clock skew", () => {
    expect(evaluateDailyCheck({ ...healthy, oldestAlertAgeHours: 24.5 }).status).toBe("green");
    expect(evaluateDailyCheck({ ...healthy, oldestAlertAgeHours: 25.5 }).status).toBe("orange");
  });
});

describe("evaluateDailyCheck — schedule awareness (no false alarms when paused)", () => {
  const paused = { ...base, expectedSlots: 0, pollingSettledOpen: false, pollingPaused: true };

  it("GREEN with zero runs when polling is paused (weekend / off-hours)", () => {
    const result = evaluateDailyCheck({ ...paused, runs: [] });
    expect(result.status).toBe("green");
    expect(result.redIssues).toEqual([]);
    expect(result.pollingPaused).toBe(true);
  });

  it("does not alarm on a stale last-poll when the window just reopened (not settled)", () => {
    // last poll was ~60h ago (before the weekend), window open but not settled
    const result = evaluateDailyCheck({
      ...base,
      pollingSettledOpen: false,
      expectedSlots: 72,
      runs: runsEndingAgo(60 * 60, 72), // 60h-old tail
    });
    expect(result.status).toBe("green");
  });
});
