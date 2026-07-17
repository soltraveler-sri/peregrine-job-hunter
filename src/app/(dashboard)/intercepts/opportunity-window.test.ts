import { describe, expect, it } from "vitest";
import { mergeOpportunityRows } from "./opportunity-window";

describe("mergeOpportunityRows", () => {
  it("keeps a tracked job in funnel data when it falls outside the score window", () => {
    const topWindow = Array.from({ length: 400 }, (_, index) => ({
      id: `ranked-${index}`,
      trackStatus: null as "saved" | null,
    }));
    const trackedOutsideWindow = {
      id: "tracked-outside-window",
      trackStatus: "saved" as const,
    };

    const opportunities = mergeOpportunityRows(topWindow, [trackedOutsideWindow]);
    const funnel = opportunities.filter((row) => row.trackStatus !== null);

    expect(opportunities).toHaveLength(401);
    expect(funnel).toEqual([trackedOutsideWindow]);
  });

  it("deduplicates tracked jobs that are already in the score window", () => {
    const windowRow = { id: "tracked-in-window", trackStatus: "applied" as const };
    const duplicateTrackedRow = { id: "tracked-in-window", trackStatus: "applied" as const };

    expect(mergeOpportunityRows([windowRow], [duplicateTrackedRow])).toEqual([windowRow]);
  });
});
