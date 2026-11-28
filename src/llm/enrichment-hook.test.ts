import { beforeEach, describe, expect, it, vi } from "vitest";
import { applyGatePolicy, DEFAULT_GATE_POLICY, mergeGatePolicy, PASSING_GATES, type GatePolicy } from "@/core/scoring-gates";
import { DEFAULT_TRACKS, tracksSchema, type Tracks } from "@/core/tracks";
import type { EnrichmentOutput } from "@/core/types";
import type { EnrichmentResult } from "./enrich";

/**
 * The enrichment hook, driven with the database, settings, caps and model
 * mocked: how it persists a verdict, routes it under the chosen track, takes a
 * second reading before an instant alert, and leaves a deferred job alone.
 */

const inserted: Array<Record<string, unknown>> = [];
const routes: Array<Record<string, unknown>> = [];
let results: Array<Partial<EnrichmentResult>> = [];
let enrichCalls = 0;
let consumeCalls = 0;
let tracks: Tracks = DEFAULT_TRACKS;
let gatePolicy: GatePolicy = DEFAULT_GATE_POLICY;
const requests: Array<Record<string, unknown>> = [];

vi.mock("@/db/client", () => {
  const chain = {
    select: () => chain,
    from: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: async () => [{ id: "c1", name: "Acme", tier: "B", industryTags: [], about: "Acme sells software.", aboutFetchedAt: new Date() }],
    insert: () => ({
      values: async (row: Record<string, unknown>) => {
        inserted.push(row);
      },
    }),
    update: () => ({
      set: (value: Record<string, unknown>) => ({
        where: async () => {
          routes.push(value);
        },
      }),
    }),
  };
  return { getDb: () => chain };
});

vi.mock("@/core/settings", () => ({
  getFilterPolicy: async () => ({
    title: { include: [], hardExclude: [], softExclude: [] },
    location: { remoteUs: "eligible", hybridOrOnsiteStates: {}, otherUs: "soft", nonUs: "ineligible" },
    employmentTypes: ["full_time"],
    routing: { instantMin: 7, digestMin: 4, exceptionalOnlyMin: 9 },
  }),
  getGatePolicy: async () => gatePolicy,
  getTracks: async () => tracks,
  getLlmModels: async () => ({ agent: "a", enrichment: "claude-cli:sonnet", classifier: "c" }),
  getScoringDirectives: async () => "",
  getDoubleReadBeforeInstant: async () => true,
}));

vi.mock("./caps", () => ({
  tryConsume: async () => {
    consumeCalls += 1;
    return { allowed: true };
  },
  recordUsage: async () => undefined,
}));

vi.mock("./profile", () => ({
  loadReadyProfile: async () => ({ markdown: "profile" }),
  ProfileNotReadyError: class extends Error {},
}));

vi.mock("./enrich", () => ({
  enrichJob: async (request: Record<string, unknown>) => {
    requests.push(request);
    const result = results[Math.min(enrichCalls++, results.length - 1)];
    return { output: null, model: "claude-cli:sonnet", tokensIn: 1, tokensOut: 1, cacheReadTokens: 0, cacheCreationTokens: 0, cachedPromptTokens: 0, providerCalls: 1, ...result };
  },
}));

const sendInstantAlert = vi.fn(async () => "sent");
vi.mock("@/notify/slack", () => ({ sendInstantAlert }));

function output(overrides: Partial<EnrichmentOutput> = {}, gates: Partial<EnrichmentOutput["gates"]> = {}): EnrichmentOutput {
  return {
    track: "main",
    companyScale: "large",
    gates: { ...PASSING_GATES, ...gates },
    dealbreakersHit: [],
    score: 8,
    rationale: "Strong fit.",
    flags: [],
    ...overrides,
  };
}

const job = {
  id: "j1",
  companyId: "c1",
  source: "greenhouse",
  title: "ML Engineer",
  applyUrl: "https://boards.greenhouse.io/acme/jobs/1",
  locations: ["Remote"],
  workplaceType: "remote",
  compMin: null,
  compMax: null,
  compCurrency: null,
  compPeriod: null,
  descriptionHtml: "<p>Ship models.</p>",
  postedAt: null,
  firstSeenAt: new Date("2026-01-05T12:00:00Z"),
} as never;

async function hook() {
  const { createEnrichmentHook } = await import("./enrichment-hook");
  return createEnrichmentHook();
}

const ctx = (extra: { flags?: string[]; modelDeadlineMs?: number } = {}) => ({
  job,
  locationEligibility: "eligible" as const,
  flags: extra.flags ?? [],
  freshness: { effectiveAt: new Date("2026-01-05T12:00:00Z"), now: new Date("2026-01-05T12:30:00Z"), maxInstantAgeMs: 24 * 3600_000 },
  modelDeadlineMs: extra.modelDeadlineMs,
});

beforeEach(() => {
  inserted.length = 0;
  routes.length = 0;
  requests.length = 0;
  enrichCalls = 0;
  consumeCalls = 0;
  tracks = DEFAULT_TRACKS;
  gatePolicy = DEFAULT_GATE_POLICY;
  sendInstantAlert.mockClear();
});

describe("deferred results", () => {
  it("stores nothing for a deferred result and skips the model for the rest of the run", async () => {
    results = [{ output: null, deferred: true }];
    const h = await hook();
    expect(await h(ctx())).toEqual({ llmCalled: false, deferred: true });
    expect(inserted).toEqual([]);
    expect(routes).toEqual([]);
    // The provider is unavailable: the next job neither calls nor consumes a cap unit.
    expect(await h(ctx())).toEqual({ llmCalled: false, deferred: true });
    expect(enrichCalls).toBe(1);
    expect(consumeCalls).toBe(1);
  });

  it("leaves the job unscored when the second reading is deferred", async () => {
    results = [{ output: output({ score: 9 }) }, { output: null, deferred: true }];
    const h = await hook();
    expect(await h(ctx())).toEqual({ llmCalled: true, deferred: true });
    expect(inserted).toEqual([]);
    expect(sendInstantAlert).not.toHaveBeenCalled();
  });

  it("still stores enrichment_failed when the model answered but the output failed validation", async () => {
    results = [{ output: null }];
    const h = await hook();
    expect(await h(ctx())).toEqual({ llmCalled: true });
    expect(inserted[0].flags).toMatchObject({ enrichment_failed: true });
  });

  it("defers without a call past the model deadline, and forwards the deadline to the provider", async () => {
    results = [{ output: output({ score: 5 }) }];
    const h = await hook();
    expect(await h(ctx({ modelDeadlineMs: Date.now() - 1 }))).toEqual({ llmCalled: false, deferred: true });
    expect(enrichCalls).toBe(0);
    const deadline = Date.now() + 60_000;
    await h(ctx({ modelDeadlineMs: deadline }));
    expect(requests[0].deadlineMs).toBe(deadline);
  });
});

describe("persisted verdict and routing", () => {
  it("stores the final and model scores, the track and the verdict", async () => {
    results = [{ output: output({ score: 5 }, { remote: "unclear" }) }];
    const h = await hook();
    await h(ctx());
    const row = inserted[0];
    expect(row).toMatchObject({ score: 5, modelScore: 5, track: "main" });
    const verdict = row.verdict as Record<string, unknown>;
    expect(verdict).toMatchObject({ track: "main", trackName: "Main", gateFailed: false, dealbreakersHit: [] });
    expect(row.flags).toMatchObject({ "track:main": true, company_scale_large: true });
    expect(routes.at(-1)).toEqual({ route: "digest" });
  });

  it("passes the enabled tracks, global dealbreakers and location context to the model", async () => {
    tracks = tracksSchema.parse([
      { id: "a", name: "A", description: "d", priority: 1 },
      { id: "b", name: "B", description: "d", priority: 2, enabled: false },
    ]);
    gatePolicy = mergeGatePolicy(DEFAULT_GATE_POLICY, { dealbreakers: [{ id: "x", description: "d", effect: "fail" }] });
    results = [{ output: output({ track: "a", score: 5 }) }];
    const h = await hook();
    await h(ctx());
    expect((requests[0].tracks as Tracks).map((t) => t.id)).toEqual(["a"]);
    expect(requests[0].dealbreakers).toEqual(gatePolicy.dealbreakers);
    expect(String(requests[0].locationContext)).toContain("remoteUs");
  });

  it("routes under the chosen track's thresholds", async () => {
    tracks = tracksSchema.parse([
      { id: "main", name: "Main", description: "d", priority: 1 },
      { id: "strict", name: "Strict", description: "d", priority: 2, routing: { instantMin: 10, digestMin: 9 } },
    ]);
    results = [{ output: output({ track: "strict", score: 8 }) }];
    const h = await hook();
    await h(ctx());
    expect(routes.at(-1)).toEqual({ route: "none" });
    expect(inserted[0].flags).toMatchObject({ "track_label:Strict": true });
  });

  it("stores a posting that fits no track silently", async () => {
    results = [{ output: output({ track: "none", score: 9 }) }];
    const h = await hook();
    await h(ctx());
    expect(inserted[0]).toMatchObject({ score: 3, modelScore: 9, track: "none" });
    expect(routes.at(-1)).toEqual({ route: "none" });
    expect(enrichCalls).toBe(1);
  });

  it("re-reads before an instant alert and routes on the lower verdict", async () => {
    results = [{ output: output({ score: 9 }) }, { output: output({ score: 7 }) }];
    const h = await hook();
    await h(ctx());
    expect(enrichCalls).toBe(2);
    expect(inserted[0]).toMatchObject({ score: 7 });
    expect((inserted[0].verdict as { doubleRead: { used: string } }).doubleRead.used).toBe("second");
    expect(routes.at(-1)).toEqual({ route: "instant" });
    expect(sendInstantAlert).toHaveBeenCalledOnce();
  });

  it("never alerts when the two readings disagree on track", async () => {
    tracks = tracksSchema.parse([
      { id: "main", name: "Main", description: "d", priority: 1 },
      { id: "other", name: "Other", description: "d", priority: 2 },
    ]);
    results = [{ output: output({ score: 9 }) }, { output: output({ track: "other", score: 9 }) }];
    const h = await hook();
    await h(ctx());
    expect(routes.at(-1)).toEqual({ route: "digest" });
    expect(inserted[0].flags).toMatchObject({ double_read_track_split: true });
    expect(sendInstantAlert).not.toHaveBeenCalled();
  });
});

describe("composeRationale", () => {
  it("keeps the model's sentence, then the gate summary, then what the policy did", async () => {
    const { composeRationale } = await import("./enrichment-hook");
    const verdict = applyGatePolicy(
      {
        track: "main",
        gates: { ...PASSING_GATES, orgType: "marketplace" },
        dealbreakersHit: [],
        modelScore: 8,
        pipelineFlags: [],
        companyScale: "large",
        employerBoardUrl: true,
      },
      DEFAULT_GATE_POLICY,
      DEFAULT_TRACKS,
    );
    const [first, second, third] = composeRationale("  A production ML role.  ", verdict).split("\n");
    expect(first).toBe("A production ML role.");
    expect(second).toContain("org [marketplace]");
    expect(third).toBe("Capped at 3 (org type: marketplace). Model said 8.");
  });
});
