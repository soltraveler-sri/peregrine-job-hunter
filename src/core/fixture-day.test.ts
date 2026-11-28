import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { EmploymentType, WorkplaceType } from "./types";
import { ILLUSTRATIVE_POLICY } from "./testing/policies";
import { normalizeJob } from "./normalize";
import { applyFilter } from "./filter";
import { computeRoute } from "./routing";

/**
 * Fixture day (PR-4, docs/history/DESIGN.md §15): ~30 synthetic canonical jobs covering
 * every policy and routing branch. Replays the full
 * filter → (mocked) enrich → route path and asserts the exact expected
 * route. Enrichment is mocked (scores injected) — the policy logic is under
 * test, not the LLM.
 */

interface FixtureDayJob {
  id: string;
  title: string;
  employmentType: EmploymentType;
  workplaceType: WorkplaceType;
  locations: string[];
  descriptionHtml?: string;
  injected: { score?: number; capExceeded?: boolean; enrichmentFailed?: boolean };
  expect: {
    filterOutcome: string;
    eligibility?: string;
    flagsInclude?: string[];
    route: string | null;
  };
  note: string;
}

const fixtureDay: FixtureDayJob[] = JSON.parse(
  readFileSync("fixtures/fixture-day/jobs.json", "utf8"),
);

const policy = ILLUSTRATIVE_POLICY;

describe("fixture day — every policy and routing branch (§7-8)", () => {
  it("covers ≥30 cases", () => {
    expect(fixtureDay.length).toBeGreaterThanOrEqual(30);
  });

  it.each(fixtureDay.map((job) => [`${job.id}: ${job.note}`, job] as const))(
    "%s",
    async (_name, fixture) => {
      // Mirror the pipeline with the classifier unavailable (rules-only):
      // normalization → filter → mocked enrichment → route.
      const normalization = await normalizeJob(
        {
          title: fixture.title,
          locations: fixture.locations,
          descriptionHtml: fixture.descriptionHtml ?? "",
          workplaceType: fixture.workplaceType,
        },
        policy,
      );

      if (fixture.expect.eligibility) {
        expect(normalization.locationEligibility).toBe(fixture.expect.eligibility);
      }

      const filter = applyFilter(
        {
          title: fixture.title,
          employmentType: fixture.employmentType,
          locationEligibility: normalization.locationEligibility,
        },
        policy,
      );
      expect(filter.outcome).toBe(fixture.expect.filterOutcome);
      for (const flag of fixture.expect.flagsInclude ?? []) {
        expect(filter.flags).toContain(flag);
      }

      if (filter.outcome !== "passed") {
        expect(fixture.expect.route).toBeNull();
        return;
      }

      // Mocked enrichment: injected score, or null for the cap-exceeded /
      // parse-failure simulations (§8: both route to digest).
      const score =
        fixture.injected.capExceeded || fixture.injected.enrichmentFailed
          ? null
          : (fixture.injected.score ?? null);

      const route = computeRoute(score, normalization.locationEligibility, policy);
      expect(route).toBe(fixture.expect.route);
    },
  );
});
