import { describe, expect, it, vi } from "vitest";
import { buildSuppressedLine } from "./blocks";
import { buildDigestGateLine, PASSING_GATES } from "@/core/scoring-gates";

vi.mock("@/db/client", () => ({ getDb: () => ({}) }));

/** Every stored outcome is visible in Slack, and a missed lane shows up by name. */
describe("the suppressed line counts every outcome", () => {
  it("shows the filtered outcomes, never folded into other, and the week's top titles outside the net", () => {
    const line = buildSuppressedLine(
      {
        total: 131,
        byReason: [
          { reason: "excluded title", count: 9 },
          { reason: "low fit", count: 2 },
        ],
        filtered: [
          { reason: "outside the title net", count: 110 },
          { reason: "awaiting a body", count: 3 },
          { reason: "stale", count: 4 },
          { reason: "wrong employment type", count: 1 },
          { reason: "ineligible location", count: 2 },
        ],
        topTitleMismatches: [
          { title: "Analytics Engineer", count: 3 },
          { title: "Research Scientist", count: 2 },
        ],
      },
      "https://example.test",
    )!;
    for (const part of ["110 outside the title net", "3 awaiting a body", "4 stale", "1 wrong employment type", "2 ineligible location", "9 excluded title", "2 low fit"]) {
      expect(line).toContain(part);
    }
    expect(line).not.toContain("other");
    expect(line).toContain("outside the net this week: Analytics Engineer (3), Research Scientist (2)");
  });
});

describe("topTitles", () => {
  it("counts case-folded titles of every function, most frequent first, capped", async () => {
    const { topTitles } = await import("./digest");
    const top = topTitles([
      "Senior Software Engineer",
      "Analytics Engineer",
      "analytics engineer",
      "Research Scientist",
      "Research Scientist",
      "Research Scientist",
      "Account Executive",
    ], 3);
    expect(top).toEqual([
      { title: "Research Scientist", count: 3 },
      { title: "Analytics Engineer", count: 2 },
      { title: "Account Executive", count: 1 },
    ]);
  });
});

describe("the held-under-the-bar line", () => {
  it("is computed from the policy's digest floor", async () => {
    const { heldUnderBarFloor, heldUnderBarLine } = await import("./digest");
    const routing = { instantMin: 7, digestMin: 4, exceptionalOnlyMin: 9 };
    expect(heldUnderBarFloor({ routing })).toBe(3);
    expect(heldUnderBarLine(0, { routing })).toBeNull();
    expect(heldUnderBarLine(5, { routing })).toBe(
      "5 scored 3 or more and stayed under the Slack bar (the digest needs 4). They are on the dashboard.",
    );
    expect(heldUnderBarLine(2, { routing: { ...routing, digestMin: 5, strictDigestMin: 6 } })).toBe(
      "2 scored 4 or more and stayed under the Slack bar (the digest needs 5, 6 outside the core titles). They are on the dashboard.",
    );
    expect(heldUnderBarFloor({ routing: { ...routing, digestMin: 1 } })).toBe(1);
  });
});

describe("the digest gate line", () => {
  it("leads with a title-only reading and both scores of a track split (V5)", () => {
    const line = buildDigestGateLine({
      track: "A",
      gates: PASSING_GATES,
      noBody: true,
      doubleRead: { first: { score: 7, track: "A" }, second: { score: 4, track: "B" }, trackSplit: { scanAgreed: true } },
    });
    expect(line?.startsWith("no body (title only) · split: A 7 / B 4 · ")).toBe(true);
    expect(buildDigestGateLine({ track: "A", gates: PASSING_GATES })).not.toContain("split");
  });
});
