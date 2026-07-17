import { describe, expect, it, vi } from "vitest";
import { ExecutionEngine, InMemoryLedger } from "@steerable/core";
import type { ActionBinding } from "@/steerable/registry.server";
import { createServerRegistry } from "@/steerable/registry.server";

const runPoll = vi.fn(async () => ({ companiesPolled: 2, jobsNew: 1, outOfBudget: false, skipped: null }));
const buildPollHooks = vi.fn(async () => ({ classify: vi.fn(), enrich: vi.fn() }));
vi.mock("@/core/pipeline", () => ({ runPoll }));
vi.mock("@/llm/poll-hooks", () => ({ buildPollHooks }));

const companyId = "00000000-0000-4000-8000-000000000003";

const undoableCases = [
  ["watchlist.add_company", "watchlist", { name: "Acme", careersUrl: "https://jobs.acme.example", tier: "A" }],
  ["watchlist.update_company", "watchlist", { id: companyId, tier: "A", status: "paused", industryTags: ["fintech"] }],
  ["watchlist.retry_resolve", "watchlist", { id: companyId, atsType: "greenhouse", atsSlug: "acme" }],
  ["watchlist.promote_company", "watchlist", { id: companyId, tier: "A" }],
  ["watchlist.dismiss_discovered", "watchlist", { id: companyId }],
  ["settings.set_freshness", "settings", { maxIngestAgeHours: 48, instantMaxAgeHours: 24 }],
  ["settings.set_caps", "settings", { classifierWeekly: 400, enrichmentWeekly: 350 }],
  ["settings.set_timezone", "settings", { timezone: "America/New_York" }],
  ["settings.set_poll_schedule", "settings", { businessHoursOnly: true, startHour: 9, endHour: 21, timezone: "America/New_York", weekends: false }],
  ["settings.set_filter_policy", "settings", { title: { include: ["product"], hardExclude: [], softExclude: [] }, location: { remoteUs: "eligible", hybridOrOnsiteStates: {}, otherUs: "ineligible", nonUs: "ineligible" }, employmentTypes: ["full_time"], routing: { instantMin: 6, digestMin: 4, exceptionalOnlyMin: 9 } }],
  ["settings.update_profile", "settings", { markdown: "Product leader focused on thoughtful tools." }],
] as const;

describe("watchlist, settings, and navigation action declarations", () => {
  for (const [actionId, surfaceId, params] of undoableCases) {
    it(`round-trips ${actionId} through ExecutionEngine and InMemoryLedger`, async () => {
      const state = { value: { before: actionId } as unknown };
      const binding: ActionBinding = {
        execute: async (next) => {
          const prior = state.value;
          state.value = next;
          return { prior };
        },
        undo: async ({ result }) => { state.value = (result as { prior: unknown }).prior; },
      };
      const registry = createServerRegistry({}, {}, { [actionId]: binding });
      registry.registerSurface(surfaceId);
      const engine = new ExecutionEngine({ registry, ledger: new InMemoryLedger(), approvalHook: async () => ({ status: "approved" }) });
      const run = engine.executeChain({ intent: actionId, surfaceId, posture: "creative-tool", steps: [{ actionId, params }] });

      await expect(run.done).resolves.toMatchObject({ status: "succeeded" });
      await expect(run.undoAll()).resolves.toMatchObject({ status: "succeeded", undoneStepIds: ["step_1"] });
      expect(state.value).toEqual({ before: actionId });
    });
  }

  it("returns and undoes the navigation directive without a server mutation", async () => {
    const registry = createServerRegistry();
    registry.registerSurface("watchlist");
    const engine = new ExecutionEngine({ registry, ledger: new InMemoryLedger(), approvalHook: async () => ({ status: "approved" }) });
    const run = engine.executeChain({ intent: "open settings", surfaceId: "watchlist", posture: "creative-tool", steps: [{ actionId: "nav.open_surface", params: { surface: "settings" } }] });

    await expect(run.done).resolves.toMatchObject({ status: "succeeded" });
    expect(run.getRecord().steps[0].executionResult).toMatchObject({ ok: true, result: { kind: "navigate", surface: "settings", priorSurface: "watchlist" } });
    await expect(run.undoAll()).resolves.toMatchObject({ status: "succeeded", undoneStepIds: ["step_1"] });
  });

  it("records poll.trigger_run as honestly irreversible without an undo handle", async () => {
    const registry = createServerRegistry();
    registry.registerSurface("watchlist");
    const engine = new ExecutionEngine({ registry, ledger: new InMemoryLedger(), approvalHook: async () => ({ status: "approved" }) });
    const run = engine.executeChain({ intent: "poll now", surfaceId: "watchlist", posture: "creative-tool", steps: [{ actionId: "poll.trigger_run", params: {} }] });

    await expect(run.done).resolves.toMatchObject({ status: "succeeded" });
    expect(runPoll).toHaveBeenCalledOnce();
    expect(buildPollHooks).toHaveBeenCalledOnce();
    expect(run.getRecord().steps[0].undo).toEqual({ noUndoReason: "honest_irreversible" });
  });
});
