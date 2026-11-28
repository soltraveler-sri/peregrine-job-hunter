import { describe, expect, it } from "vitest";
import {
  applyGatePolicy,
  buildDigestGateLine,
  buildVerdictNote,
  DEFAULT_GATE_POLICY,
  gatePolicySchema,
  mergeGatePolicy,
  parseGatePolicyFile,
  PASSING_GATES,
  type GateBlock,
  type GateInput,
  type GatePolicy,
} from "./scoring-gates";
import { ConfigFileError } from "./config-file";
import { DEFAULT_TRACKS, tracksSchema, type TrackInput } from "./tracks";

const input = (gates: Partial<GateBlock> = {}, extra: Partial<GateInput> = {}): GateInput => ({
  track: "main",
  gates: { ...PASSING_GATES, ...gates },
  dealbreakersHit: [],
  modelScore: 8,
  pipelineFlags: [],
  companyScale: "midsize",
  employerBoardUrl: true,
  ...extra,
});

const run = (i: GateInput, policy: GatePolicy = DEFAULT_GATE_POLICY, tracks = DEFAULT_TRACKS) =>
  applyGatePolicy(i, policy, tracks);

const tracks = (list: TrackInput[]) => tracksSchema.parse(list);

const MULTI = tracks([
  { id: "applied-ml", name: "Applied ML", description: "Production ML roles.", priority: 1 },
  {
    id: "analytics",
    name: "Analytics",
    description: "Experimentation roles.",
    priority: 2,
    scoreDelta: -1,
    routing: { instantMin: 9, digestMin: 6 },
    dealbreakers: [{ id: "reporting-only", description: "Dashboards only.", effect: "cap", cap: 4 }],
  },
  {
    id: "contract",
    name: "Contract",
    description: "Fixed-term engagements.",
    priority: 3,
    policy: { findingCaps: { contractOrTemp: null }, remoteCaps: { hybrid_or_onsite: null } },
  },
  { id: "paused", name: "Paused", description: "Not in use.", priority: 4, enabled: false },
]);

describe("defaults", () => {
  it("parses {} to the shipped, permissive policy", () => {
    expect(gatePolicySchema.parse({})).toEqual(DEFAULT_GATE_POLICY);
    expect(DEFAULT_GATE_POLICY).toMatchObject({
      hardFailScore: 3,
      noTrackCap: null,
      remoteCaps: { hybrid_or_onsite: 3, residency_restricted: 3, outside_region: 3, unclear: 5 },
      orgTypeCaps: { marketplace: 3 },
      leadershipCaps: {},
      travelCaps: { regular: 5 },
      findingCaps: {},
      titleFlagCaps: {},
      payFloor: { annualUsd: null, belowFloorCap: 4 },
      unverifiedLiveCap: null,
      dealbreakers: [],
    });
  });

  it("passes a clean posting through untouched", () => {
    const v = run(input());
    expect(v.score).toBe(8);
    expect(v.caps).toEqual([]);
    expect(v.adjustments).toEqual([]);
    expect(v.gateFailed).toBe(false);
    expect(v.forbidInstant).toBe(false);
    expect(v.track).toBe("main");
    expect(v.derivedFlags).toContain("track:main");
    // One track: no badge label.
    expect(v.derivedFlags.some((f) => f.startsWith("track_label:"))).toBe(false);
    expect(buildVerdictNote(v)).toBe("");
  });
});

describe("remote, org, leadership, travel and finding caps", () => {
  it("caps by the remote finding, failing an on-site role at hardFailScore", () => {
    const onsite = run(input({ remote: "hybrid_or_onsite" }));
    expect(onsite.score).toBe(3);
    expect(onsite.gateFailed).toBe(true);
    expect(onsite.forbidInstant).toBe(true);
    expect(run(input({ remote: "unclear" })).score).toBe(5);
    expect(run(input({ remote: "residency_restricted" })).score).toBe(3);
    expect(run(input({ remote: "outside_region" })).score).toBe(3);
  });

  it("lets a user who accepts on-site work remove the remote cap", () => {
    const policy = mergeGatePolicy(DEFAULT_GATE_POLICY, { remoteCaps: { hybrid_or_onsite: null } });
    expect(policy.remoteCaps).toEqual({ residency_restricted: 3, outside_region: 3, unclear: 5 });
    expect(run(input({ remote: "hybrid_or_onsite" }), policy).score).toBe(8);
  });

  it("applies org, leadership, travel and boolean-finding caps only where configured", () => {
    expect(run(input({ orgType: "marketplace" })).score).toBe(3);
    expect(run(input({ orgType: "agency_or_consultancy" })).score).toBe(8);
    expect(run(input({ travel: "regular" })).score).toBe(5);
    expect(run(input({ leadership: "director_plus" })).score).toBe(8);
    expect(run(input({ contractOrTemp: true, extremeHoursSignal: true })).score).toBe(8);

    const policy = mergeGatePolicy(DEFAULT_GATE_POLICY, {
      leadershipCaps: { director_plus: 4 },
      findingCaps: { contractOrTemp: 5, extremeHoursSignal: 4 },
    });
    expect(run(input({ leadership: "director_plus" }), policy).score).toBe(4);
    const both = run(input({ contractOrTemp: true, extremeHoursSignal: true }), policy);
    expect(both.score).toBe(4);
    expect(both.caps.map((c) => c.cap)).toEqual([4, 5]);
  });

  it("caps on a configured title flag", () => {
    const policy = mergeGatePolicy(DEFAULT_GATE_POLICY, { titleFlagCaps: { adjacent_title: 5 } });
    const v = run(input({}, { pipelineFlags: ["adjacent_title:analyst"] }), policy);
    expect(v.score).toBe(5);
    expect(v.caps[0].reason).toBe("adjacent title (analyst)");
  });
});

describe("health adjustments and their floors", () => {
  it("costs one point per event, with the two events sharing a one-point floor", () => {
    const cut = run(input({ workforceCut: "10% layoff in 2025" }));
    expect(cut.score).toBe(7);
    const both = run(input({ workforceCut: "layoff", saleProcess: "exploring a sale" }));
    expect(both.adjustments.reduce((s, a) => s + a.delta, 0)).toBe(-1);
    expect(both.score).toBe(7);
  });

  it("floors ownership and events together at healthDeltaFloor", () => {
    const v = run(input({ ownership: "pe_lean_cut", workforceCut: "layoff", saleProcess: "sale" }));
    expect(v.adjustments.reduce((s, a) => s + a.delta, 0)).toBe(-2);
    expect(v.score).toBe(6);

    const tight = mergeGatePolicy(DEFAULT_GATE_POLICY, { healthDeltaFloor: -1 });
    const floored = run(input({ ownership: "pe_lean_cut", workforceCut: "layoff" }), tight);
    expect(floored.adjustments).toEqual([{ delta: -1, reason: "cost-cutting PE owner" }]);
  });

  it("never stacks an adjustment under a failed gate", () => {
    const v = run(input({ remote: "hybrid_or_onsite", workforceCut: "layoff" }));
    expect(v.adjustments).toEqual([]);
    expect(v.score).toBe(3);
  });
});

describe("pay floor", () => {
  const floor = mergeGatePolicy(DEFAULT_GATE_POLICY, { payFloor: { annualUsd: 140_000 } });

  it("does nothing without a configured floor", () => {
    const v = run(input({ payMin: 90_000, payMax: 110_000, payPeriod: "year" }));
    expect(v.pay?.belowFloor).toBe(false);
    expect(v.score).toBe(8);
  });

  it("caps a range whose top is under the floor, annualizing hourly pay", () => {
    const annual = run(input({ payMin: 100_000, payMax: 130_000, payPeriod: "year" }), floor);
    expect(annual.score).toBe(4);
    expect(annual.derivedFlags).toContain("below-pay-floor");
    const hourly = run(input({ payMin: 60, payMax: 65, payPeriod: "hour" }), floor);
    expect(hourly.pay?.max).toBe(65 * 2080);
    expect(hourly.score).toBe(4);
    const enough = run(input({ payMin: 120_000, payMax: 150_000, payPeriod: "year" }), floor);
    expect(enough.score).toBe(8);
  });

  it("prefers the posted structured pay over the model's reading", () => {
    const v = run(
      input({ payMin: 50_000, payMax: 60_000, payPeriod: "year" }, { postedPay: { min: 150_000, max: 180_000, period: "year" } }),
      floor,
    );
    expect(v.pay).toMatchObject({ source: "posted", max: 180_000, belowFloor: false });
  });

  it("ignores pay in another currency", () => {
    const v = run(input({}, { postedPay: { min: 50_000, max: 60_000, period: "year", currency: "EUR" } }), floor);
    expect(v.pay).toBeNull();
  });
});

describe("unverified postings", () => {
  it("forbids instant without capping by default", () => {
    const v = run(input({}, { employerBoardUrl: false }));
    expect(v.score).toBe(8);
    expect(v.unverifiedLive).toBe(true);
    expect(v.forbidInstant).toBe(true);
    expect(v.derivedFlags).toContain("unverified-live");
  });

  it("caps when the policy sets unverifiedLiveCap", () => {
    const policy = mergeGatePolicy(DEFAULT_GATE_POLICY, { unverifiedLiveCap: 6 });
    expect(run(input({}, { employerBoardUrl: false }), policy).score).toBe(6);
  });
});

describe("tracks", () => {
  it("holds a posting that fits no track at hardFailScore by default", () => {
    const v = run(input({}, { track: "none" }));
    expect(v.score).toBe(3);
    expect(v.gateFailed).toBe(true);
    expect(v.track).toBe("none");
    expect(v.trackName).toBeNull();
    expect(v.derivedFlags).toEqual(expect.arrayContaining(["track:none", "no-track"]));
  });

  it("uses noTrackCap when set", () => {
    const policy = mergeGatePolicy(DEFAULT_GATE_POLICY, { noTrackCap: 5 });
    expect(run(input({}, { track: "none" }), policy).score).toBe(5);
  });

  it("treats a disabled or unknown track as no track", () => {
    expect(run(input({}, { track: "paused" }), DEFAULT_GATE_POLICY, MULTI).track).toBe("none");
    expect(run(input({}, { track: "ghost" }), DEFAULT_GATE_POLICY, MULTI).caps[0].reason).toContain("ghost");
  });

  it("applies the track's scoreDelta before ceilings and its routing", () => {
    const v = run(input({}, { track: "analytics" }), DEFAULT_GATE_POLICY, MULTI);
    expect(v.score).toBe(7);
    expect(v.adjustments).toEqual([{ delta: -1, reason: "track Analytics" }]);
    expect(v.routing).toEqual({ instantMin: 9, digestMin: 6 });
    expect(v.derivedFlags).toContain("track_label:Analytics");

    // A cap still means "at most": the delta prices the fit, the cap applies last.
    const capped = run(input({ remote: "unclear" }, { track: "analytics" }), DEFAULT_GATE_POLICY, MULTI);
    expect(capped.score).toBe(5);
  });

  it("merges the track's policy overrides over the global policy", () => {
    const global = mergeGatePolicy(DEFAULT_GATE_POLICY, { findingCaps: { contractOrTemp: 5 } });
    const seat = input({ contractOrTemp: true, remote: "hybrid_or_onsite" });
    expect(run({ ...seat, track: "applied-ml" }, global, MULTI).score).toBe(3);
    const onContract = run({ ...seat, track: "contract" }, global, MULTI);
    expect(onContract.caps).toEqual([]);
    expect(onContract.score).toBe(8);
    // The global policy object is not mutated by the merge.
    expect(global.findingCaps).toEqual({ contractOrTemp: 5 });
  });
});

describe("dealbreakers", () => {
  const policy = mergeGatePolicy(DEFAULT_GATE_POLICY, {
    dealbreakers: [{ id: "clearance-required", description: "Requires a clearance.", effect: "fail" }],
  });

  it("fails on a global dealbreaker the model reported", () => {
    const v = run(input({}, { dealbreakersHit: ["clearance-required"] }), policy);
    expect(v.score).toBe(3);
    expect(v.gateFailed).toBe(true);
    expect(v.dealbreakers).toEqual([
      { id: "clearance-required", description: "Requires a clearance.", effect: "fail", cap: 3, source: "global" },
    ]);
    expect(v.derivedFlags).toContain("dealbreaker:clearance-required");
  });

  it("caps on a track dealbreaker, only on that track", () => {
    const hit = { dealbreakersHit: ["reporting-only"] };
    expect(run(input({}, { ...hit, track: "analytics" }), policy, MULTI).score).toBe(4);
    expect(run(input({}, { ...hit, track: "applied-ml" }), policy, MULTI).score).toBe(8);
  });

  it("ignores ids that are not configured", () => {
    expect(run(input({}, { dealbreakersHit: ["made-up"] }), policy).score).toBe(8);
  });

  it("rejects a cap dealbreaker without a cap, and duplicate ids", () => {
    expect(() => parseGatePolicyFile(JSON.stringify({ dealbreakers: [{ id: "x", description: "d", effect: "cap" }] }))).toThrow(
      /needs a cap/,
    );
    const dup = { id: "x", description: "d", effect: "fail" };
    expect(() => parseGatePolicyFile(JSON.stringify({ dealbreakers: [dup, dup] }))).toThrow(/duplicate dealbreaker id/);
  });
});

describe("parseGatePolicyFile", () => {
  it("accepts overrides with $comment keys and rejects misspelt keys", () => {
    const parsed = parseGatePolicyFile(JSON.stringify({ $comment: "notes", payFloor: { annualUsd: 120000 } }));
    expect(parsed).toEqual({ payFloor: { annualUsd: 120000 } });
    try {
      parseGatePolicyFile(JSON.stringify({ remoteCap: { unclear: 4 } }));
      throw new Error("expected a failure");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigFileError);
      expect((error as ConfigFileError).issues.join(" ")).toMatch(/remoteCap/);
    }
    expect(() => parseGatePolicyFile("{ not json")).toThrow(/not valid JSON/);
    expect(() => parseGatePolicyFile(JSON.stringify({ remoteCaps: { hybrid: 3 } }))).toThrow(ConfigFileError);
  });

  it("parses the shipped example file", async () => {
    const { readFileSync } = await import("node:fs");
    const overrides = parseGatePolicyFile(readFileSync("operator/examples/gate-policy.json", "utf8"));
    const policy = mergeGatePolicy(DEFAULT_GATE_POLICY, overrides);
    expect(policy.payFloor.annualUsd).toBe(140_000);
    expect(policy.remoteCaps.hybrid_or_onsite).toBe(3);
    expect(policy.dealbreakers.length).toBeGreaterThan(0);
  });
});

describe("summaries", () => {
  it("explains what the deterministic layer did", () => {
    const v = run(input({ remote: "unclear", workforceCut: "layoff" }));
    expect(buildVerdictNote(v)).toBe("Capped at 5 (remote: unclear); -1 for workforce cut: layoff. Model said 8.");
    expect(v.summary).toContain("remote [unclear]");
    expect(v.summary).toContain("track [Main]");
  });

  it("builds a digest gate line from the stored verdict, showing only non-default readings", () => {
    const v = run(input({ remote: "remote_ok", contractOrTemp: true, hoursPerWeek: 20, payMin: 150_000, payMax: 180_000, payPeriod: "year" }));
    const line = buildDigestGateLine({ gates: { ...PASSING_GATES, contractOrTemp: true, hoursPerWeek: 20 }, pay: v.pay, dealbreakers: [{ id: "x" }] });
    expect(line).toBe("$150k-$180k · remote · in house · contract or temp · 20h/wk · dealbreaker x");
    expect(buildDigestGateLine(null)).toBeNull();
    expect(buildDigestGateLine({ score: 3 })).toBeNull();
  });

  it("notes a title-only reading first", () => {
    expect(run(input({}, { pipelineFlags: ["no_body"] })).summary.startsWith("No body: scored on the title")).toBe(true);
  });
});

describe("structured workplace type versus an unclear remote reading", () => {
  it("treats a board-marked on-site or hybrid posting the model read as unclear as on-site", () => {
    for (const workplaceType of ["onsite", "hybrid"] as const) {
      const verdict = run(input({ remote: "unclear" }, { workplaceType }));
      expect(verdict.score).toBe(DEFAULT_GATE_POLICY.remoteCaps.hybrid_or_onsite);
      expect(verdict.summary).toContain("remote [hybrid or onsite]");
    }
  });

  it("keeps unclear when the source says nothing, and never overrides a remote reading", () => {
    expect(run(input({ remote: "unclear" }, { workplaceType: "unknown" })).score).toBe(DEFAULT_GATE_POLICY.remoteCaps.unclear);
    expect(run(input({ remote: "remote_ok" }, { workplaceType: "onsite" })).score).toBe(8);
  });
});
