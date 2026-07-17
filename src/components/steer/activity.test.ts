import { describe, expect, it } from "vitest";
import {
  partitionActivityInvocations,
  summarizeActivityInvocation,
  type ActivityInvocation,
} from "./activity";

function invocation(
  invocationId: string,
  status: ActivityInvocation["steps"][number]["status"] = "succeeded",
): ActivityInvocation {
  return {
    invocationId,
    steps: [
      {
        stepId: `${invocationId}-step`,
        actionId: "watchlist.add_company",
        title: "Add company to watchlist",
        status,
        undoAvailable: status === "succeeded",
      },
    ],
  };
}

describe("activity archive", () => {
  it("keeps gates, active work, and cross-surface retries out of the archive", () => {
    const held = invocation("held", "held");
    const executing = invocation("executing", "executing");
    const retry = {
      ...invocation("retry", "failed"),
      crossSurface: {
        status: "failed" as const,
        targetSurfaceId: "watchlist",
        message: "Retry available",
        retryable: true,
      },
    };
    const completed = invocation("completed");

    const result = partitionActivityInvocations([held, executing, retry, completed]);

    expect(result.attention.map((item) => item.invocationId)).toEqual([
      "held",
      "executing",
      "retry",
    ]);
    expect(result.archived.map((item) => item.invocationId)).toEqual(["completed"]);
  });

  it("shows only the five most recent archived rows until older activity is requested", () => {
    const invocations = Array.from({ length: 8 }, (_, index) => invocation(`inv-${index + 1}`));

    const capped = partitionActivityInvocations(invocations);
    expect(capped.visibleArchived.map((item) => item.invocationId)).toEqual([
      "inv-8",
      "inv-7",
      "inv-6",
      "inv-5",
      "inv-4",
    ]);
    expect(capped.olderCount).toBe(3);
    expect(
      partitionActivityInvocations(invocations, { showOlder: true }).visibleArchived,
    ).toHaveLength(8);
  });

  it("consolidates repeated action titles and reports the terminal status", () => {
    const repeated = invocation("batch");
    repeated.steps = Array.from({ length: 8 }, (_, index) => ({
      ...repeated.steps[0],
      stepId: `step-${index}`,
    }));
    expect(summarizeActivityInvocation(repeated)).toEqual({
      title: "Add company to watchlist ×8",
      status: "completed",
    });
    repeated.steps[3] = { ...repeated.steps[3], status: "failed" };
    expect(summarizeActivityInvocation(repeated).status).toBe("failed");
  });
});
