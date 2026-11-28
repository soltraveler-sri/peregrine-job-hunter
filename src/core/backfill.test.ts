import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The backfill applies the live path's body rule, and stops at the model
 * deadline or on a deferred result instead of spinning on a row the hook left
 * unscored.
 */

let queue: Array<Record<string, unknown>> = [];
const sets: Array<Record<string, unknown>> = [];
vi.mock("@/db/client", () => {
  const chain = {
    select: () => chain,
    from: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: async () => (queue.length > 0 ? [queue.shift()] : []),
    execute: async () => undefined,
    update: () => ({
      set: (value: Record<string, unknown>) => ({
        where: async () => {
          sets.push(value);
        },
      }),
    }),
  };
  return { getDb: () => chain };
});
vi.mock("@/llm/caps", () => ({ getUsageThisWeek: async () => ({ enrichment: { remaining: 100 }, classifier: { remaining: 100 } }) }));

const now = new Date("2026-09-25T15:00:00Z");
const row = (source: string, hoursAgo: number) => ({
  id: `${source}-${hoursAgo}`,
  source,
  title: "Data Scientist",
  descriptionHtml: "",
  filterFlags: ["senior_title"],
  locationEligibility: "eligible",
  postedAt: null,
  firstSeenAt: new Date(now.getTime() - hoursAgo * 3_600_000),
});

async function backfill(enrich: ReturnType<typeof vi.fn>, modelDeadlineMs?: number) {
  const { runBackfill } = await import("./backfill");
  return runBackfill({
    policy: {} as never,
    freshnessPolicy: { maxIngestAgeHours: 72, instantMaxAgeHours: 24 },
    enrich: enrich as never,
    now,
    deadlineMs: Date.now() + 60_000,
    modelDeadlineMs,
  });
}

describe("runBackfill enrichment pass", () => {
  beforeEach(() => {
    queue = [];
    sets.length = 0;
  });

  it("holds a lazy board's bodiless row inside its hold, and scores any other bodiless row with no_body", async () => {
    queue = [row("breezy", 2), row("theirstack", 2)];
    const enrich = vi.fn(async () => ({ llmCalled: true }));
    const result = await backfill(enrich);
    expect(sets[0]).toEqual({ filterOutcome: "awaiting_description" });
    expect(enrich).toHaveBeenCalledTimes(1);
    const ctx = (enrich.mock.calls[0] as unknown[])[0] as { flags: string[]; job: { id: string } };
    expect(ctx.job.id).toBe("theirstack-2");
    expect(ctx.flags).toEqual(["senior_title", "no_body"]);
    expect(result.enrichments).toBe(1);
  });

  it("starts no model call past the model deadline", async () => {
    queue = [row("theirstack", 2)];
    const enrich = vi.fn(async () => ({ llmCalled: true }));
    await backfill(enrich, Date.now() - 1);
    expect(enrich).not.toHaveBeenCalled();
  });

  it("stops when the hook defers a row rather than selecting it again", async () => {
    queue = [row("theirstack", 2), row("theirstack", 3)];
    const enrich = vi.fn(async () => ({ llmCalled: false, deferred: true }));
    await backfill(enrich);
    expect(enrich).toHaveBeenCalledTimes(1);
  });

  it("stops on a deferred second reading too, and does not count it as scored", async () => {
    queue = [row("theirstack", 2), row("theirstack", 3)];
    const enrich = vi.fn(async () => ({ llmCalled: true, deferred: true }));
    const result = await backfill(enrich);
    expect(enrich).toHaveBeenCalledTimes(1);
    expect(result.enrichments).toBe(0);
  });
});
