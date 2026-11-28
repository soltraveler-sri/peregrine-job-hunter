import { describe, expect, it, vi } from "vitest";

/**
 * The enrichment hook reads the profile, gate policy and tracks when it is
 * built, so pending config upgrades must run first or the first poll after an
 * upgrade scores on the old settings.
 */
const order: string[] = [];
vi.mock("@/core/config-upgrades", () => ({
  applyPendingConfigUpgrades: async () => {
    order.push("upgrades");
    return { upgradeId: "x", applied: false, steps: [] };
  },
}));
vi.mock("@/llm/classifier", () => ({ createClassifier: () => ({ classify: async () => null }) }));
vi.mock("@/llm/enrichment-hook", () => ({
  createEnrichmentHook: async () => {
    order.push("hook");
    return async () => ({ llmCalled: false });
  },
  ProfileNotReadyError: class extends Error {},
}));

describe("buildPollHooks", () => {
  it("applies pending config upgrades before the enrichment hook reads its settings", async () => {
    const { buildPollHooks } = await import("./poll-hooks");
    await buildPollHooks();
    expect(order).toEqual(["upgrades", "hook"]);
  });
});
