import { describe, expect, it } from "vitest";
import { buildDigestMessages, SLACK_BLOCK_LIMIT, type DigestItem } from "./blocks";
import { formatWideNetLine, summarizeWideNet, wideNetReportDue } from "./wide-net-report";

/**
 * The weekly trial-terms line (first month only) and the digest split at
 * Slack's 50-block limit. Every date is supplied, so nothing here moves with
 * the wall clock.
 */

const start = new Date("2026-09-24T12:00:00Z");
const days = (n: number) => new Date(start.getTime() + n * 86_400_000);

describe("wideNetReportDue", () => {
  it("is not due before the first full week, nor without a start", () => {
    expect(wideNetReportDue(days(6.9), start, null)).toBe(false);
    expect(wideNetReportDue(days(10), null, null)).toBe(false);
  });

  it("is due weekly through the first month, then stops", () => {
    expect(wideNetReportDue(days(7), start, null)).toBe(true);
    expect(wideNetReportDue(days(10), start, days(7))).toBe(false);
    expect(wideNetReportDue(days(14), start, days(7))).toBe(true);
    expect(wideNetReportDue(days(35), start, days(28))).toBe(true);
    expect(wideNetReportDue(days(45), start, days(35))).toBe(false);
  });

  it("holds across a DST change and a month boundary (US clocks change 2026-11-01)", () => {
    const late = new Date("2026-10-30T12:00:00Z");
    expect(wideNetReportDue(new Date("2026-11-06T12:00:00Z"), late, null)).toBe(true);
  });
});

describe("summarizeWideNet", () => {
  const row = (over: Partial<Parameters<typeof summarizeWideNet>[0][number]>) => ({
    filterOutcome: "passed",
    filterFlags: ["wide_net_title:analytics engineer"],
    source: "greenhouse",
    normalizationMethod: "rules",
    route: "digest",
    score: 5,
    enrichmentModel: "gpt-6-luna",
    ...over,
  });

  it("counts only rows a trial term alone admitted, with their cost and outcome", () => {
    const stats = summarizeWideNet([
      row({}),
      row({ source: "theirstack", score: 7, route: "instant", normalizationMethod: "classifier" }),
      row({ filterOutcome: "ic_prescreen_dropped", score: null, route: null, enrichmentModel: null, filterFlags: ["wide_net_title:research scientist", "ic_prescreen:direct reports"] }),
      row({ filterFlags: ["leadership_title:director"] }),
    ]);
    expect(stats).toMatchObject({
      admitted: 3,
      prescreenDropped: 1,
      enrichmentCalls: 2,
      classifierCalls: 1,
      theirstackCredits: 1,
      scores: { low: 0, mid: 1, high: 1 },
      reachedSlack: 2,
    });
    expect(stats.topTerms[0]).toEqual({ term: "analytics engineer", count: 2 });
    expect(formatWideNetLine(stats)).toContain("3 admitted");
  });
});

describe("buildDigestMessages", () => {
  const item = (i: number): DigestItem => ({
    jobId: `j${i}`,
    title: `Data Scientist ${i} ${"x".repeat(400)}`,
    companyName: "Acme",
    score: 5,
    locationEligibility: "eligible",
    applyUrl: "https://jobs.lever.co/acme/1",
    gateLine: "remote pass · in-house · no metric · peers named · owner independent",
  });

  it("returns one message when the digest fits", () => {
    expect(buildDigestMessages([item(1)], { dashboardBaseUrl: "https://x", timezone: "UTC" })).toHaveLength(1);
  });

  it("splits a long digest so no message exceeds 50 blocks, with the footer on the last part", () => {
    const messages = buildDigestMessages(
      Array.from({ length: 1200 }, (_, i) => item(i)),
      { dashboardBaseUrl: "https://x", timezone: "UTC", footerLines: ["Trial title terms, last 7 days"] },
    );
    expect(messages.length).toBeGreaterThan(1);
    for (const message of messages) expect(message.blocks.length).toBeLessThanOrEqual(SLACK_BLOCK_LIMIT);
    expect(JSON.stringify(messages.at(-1)!.blocks)).toContain("Trial title terms");
    expect(messages[0].text).toContain(`part 1 of ${messages.length}`);
  });
});
