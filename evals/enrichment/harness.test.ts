import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { isEmployerBoardUrl } from "@/core/apply-url";
import { computeRoute } from "@/core/routing";
import { applyGatePolicy, PASSING_GATES, type GateBlock } from "@/core/scoring-gates";
import type { EnrichmentOutput } from "@/core/types";
import {
  loadCaseDefinitions,
  resolveEnrichmentCase,
  type ResolvedEnrichmentCase,
} from "./cases";
import {
  bandMatches,
  gradeEnrichmentOutput,
  reliabilitySummary,
  scoreToBand,
} from "./grading";
import { parseJudgeOutput } from "./judge";
import {
  casesForPersona,
  loadFilePersona,
  PERSONAL_EXPECTATIONS_DIR,
  PERSONAS_DIR,
  validateExpectationCoverage,
  type EvalPersona,
} from "./persona";
import { computeCallPlan } from "./runner";
import {
  caseExpectationSchema,
  enrichmentCaseSchema,
  expectationsFileSchema,
  syntheticPostingFixtureSchema,
  type CaseExpectation,
  type ConcreteScoreBand,
} from "./schemas";

const CASES_DIR = resolve(process.cwd(), "evals/enrichment/cases");
const definitions = loadCaseDefinitions();
const personaIds = readdirSync(PERSONAS_DIR, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(resolve(PERSONAS_DIR, entry.name, "expectations.json")))
  .map((entry) => entry.name)
  .filter((id) => id !== "personal");
const personas = new Map<string, EvalPersona>(
  personaIds.map((id) => [id, loadFilePersona(resolve(PERSONAS_DIR, id))]),
);
const examplePersona = personas.get("example")!;
const resolved = new Map<string, ResolvedEnrichmentCase>();

beforeAll(async () => {
  for (const definition of definitions) {
    resolved.set(definition.id, await resolveEnrichmentCase(definition, examplePersona.filterPolicy));
  }
});

describe("case corpus", () => {
  it("holds 12-16 synthetic cases, each file schema-valid with a matching fixture", () => {
    const files = readdirSync(CASES_DIR).filter((name) => name.endsWith(".json"));
    expect(files.length).toBeGreaterThanOrEqual(12);
    expect(files.length).toBeLessThanOrEqual(16);
    for (const name of files) {
      const definition = enrichmentCaseSchema.parse(JSON.parse(readFileSync(resolve(CASES_DIR, name), "utf8")));
      expect(name).toBe(`${definition.id}.json`);
      expect(definition.source.kind).toBe("synthetic");
      const fixture = syntheticPostingFixtureSchema.parse(
        JSON.parse(readFileSync(resolve(process.cwd(), definition.source.fixture), "utf8")),
      );
      expect(new RegExp(definition.source.titlePattern, "i").test(fixture.posting.title)).toBe(true);
    }
    expect(files).toHaveLength(definitions.length);
  });

  it("resolves every case to one posting, with the pipeline's own evidence flags", () => {
    expect(resolved.size).toBe(definitions.length);
    expect(resolved.get("no-body-title-only")!.pipelineFlags).toContain("no_body");
    expect(resolved.get("strong-fit-senior-mle-forecasting")!.pipelineFlags).not.toContain("no_body");
    expect(resolved.get("multi-contract-engagement")!.pipelineFlags).toEqual(
      expect.arrayContaining(["hours_stated:40", "employment_type:contract"]),
    );
    expect(resolved.get("gate-below-pay-floor")!.job).toMatchObject({ compMax: 125000, compPeriod: "year" });
  });

  it("covers every gate consequence the task names, plus the controls", () => {
    const strata = new Set(definitions.flatMap((item) => item.strata));
    for (const required of [
      "strong-fit", "adjacent", "data-analyst", "data-engineer", "research-scientist", "mlops",
      "off-target", "remote-hybrid", "remote-residency", "org-staffing", "org-marketplace",
      "travel", "pay-floor", "leadership", "ownership", "workforce-cut", "no-body", "multi-track",
    ]) {
      expect(strata, required).toContain(required);
    }
  });

  it("treats a missing cases directory as an empty corpus", () => {
    expect(loadCaseDefinitions(resolve(process.cwd(), "evals/enrichment/no-such-dir"))).toEqual([]);
  });
});

describe("personas and expectation coverage", () => {
  it("ships the single-track example and the multi-track variant", () => {
    expect(personaIds.sort()).toEqual(["example", "example-multi-track"]);
  });

  it("gives every case at least one persona, and only personas that exist", () => {
    for (const definition of definitions) {
      expect(definition.personas.length).toBeGreaterThan(0);
      for (const id of definition.personas) expect(personaIds, `${definition.id} -> ${id}`).toContain(id);
    }
  });

  it("covers exactly the cases that list each persona", () => {
    for (const [id, persona] of personas) {
      expect(persona.expectations.persona).toBe(id);
      expect(() => validateExpectationCoverage(casesForPersona(definitions, id), persona.expectations)).not.toThrow();
    }
    const localPath = resolve(PERSONAL_EXPECTATIONS_DIR, "expectations.json");
    if (existsSync(localPath)) {
      const local = expectationsFileSchema.parse(JSON.parse(readFileSync(localPath, "utf8")));
      expect(() => validateExpectationCoverage(definitions, local, "subset")).not.toThrow();
    }
  });

  it("rejects missing and unexpected case ids", () => {
    expect(() =>
      validateExpectationCoverage(definitions, {
        persona: "broken",
        cases: { unexpected: caseExpectationSchema.parse({ band: "1-3" }) },
      }),
    ).toThrow(/missing=.*unexpected=.*unexpected/);
    expect(() =>
      validateExpectationCoverage(definitions, { persona: "subset", cases: {} }, "subset"),
    ).not.toThrow();
  });

  it("names only tracks and dealbreakers the persona actually configures", () => {
    for (const [id, persona] of personas) {
      const trackIds = [...persona.tracks.map((track) => track.id), "none"];
      const dealbreakerIds = [
        ...persona.gatePolicy.dealbreakers.map((d) => d.id),
        ...persona.tracks.flatMap((track) => track.dealbreakers.map((d) => d.id)),
      ];
      for (const [caseId, expectation] of Object.entries(persona.expectations.cases)) {
        for (const track of [expectation.track ?? []].flat()) expect(trackIds, `${id}/${caseId}`).toContain(track);
        for (const d of expectation.dealbreakers) expect(dealbreakerIds, `${id}/${caseId}`).toContain(d);
      }
    }
  });

  it("loads the multi-track persona from operator/examples/tracks.multi.example.json", () => {
    const multi = personas.get("example-multi-track")!;
    expect(multi.files.tracks).toBe("operator/examples/tracks.multi.example.json");
    expect(multi.tracks.map((track) => track.id)).toEqual(["applied-ml", "analytics-ds", "contract"]);
    const contract = multi.tracks.find((track) => track.id === "contract")!;
    expect(contract.routing).toEqual({ instantMin: 9, digestMin: 6 });
    expect(contract.policy.findingCaps).toEqual({ contractOrTemp: null });
    expect(multi.tracks.find((track) => track.id === "analytics-ds")!.dealbreakers.map((d) => d.id)).toEqual([
      "reporting-only",
    ]);
    // Same candidate and global policy as the single-track persona.
    expect(multi.hashes.profileSha256).toBe(examplePersona.hashes.profileSha256);
    expect(multi.hashes.gatePolicySha256).toBe(examplePersona.hashes.gatePolicySha256);
    expect(multi.hashes.systemBlocksSha256).not.toBe(examplePersona.hashes.systemBlocksSha256);
    expect(multi.gatePolicy.payFloor.annualUsd).toBe(140000);
    expect(multi.locationContext).toContain("remoteUs");
  });

  it("reads the example persona from the shipped operator examples", () => {
    expect(examplePersona.files).toMatchObject({
      profile: "operator/examples/operator-profile.md",
      scoringDirectives: "operator/examples/scoring-directives.md",
      tracks: "operator/examples/tracks.json",
      gatePolicy: "operator/examples/gate-policy.json",
    });
    expect(examplePersona.tracks.map((track) => track.id)).toEqual(["main"]);
    expect(examplePersona.gatePolicy.dealbreakers.map((d) => d.id)).toEqual([
      "clearance-required",
      "weapons-or-surveillance",
    ]);
  });
});

/**
 * Expectations must be satisfiable under the persona's own policy: replaying
 * the expected findings through the production gate policy, at every model
 * score the expectation allows, must land in the expected final band and
 * route. Catches a mis-specified expectation without a model call.
 */
describe("expectations are consistent with the gate policy", () => {
  const bandScores = (band: CaseExpectation["modelBand"]): number[] => {
    const ranges: Record<ConcreteScoreBand, number[]> = {
      "1-3": [1, 2, 3],
      "4-6": [4, 5, 6],
      "7-10": [7, 8, 9, 10],
    };
    if (!band || band === "any") return [];
    return [band].flat().flatMap((b) => ranges[b as ConcreteScoreBand]);
  };

  for (const id of ["example", "example-multi-track"]) {
    it(`${id}: final band and route follow from the expected findings`, () => {
      const persona = personas.get(id)!;
      let checked = 0;
      for (const [caseId, expectation] of Object.entries(persona.expectations.cases)) {
        const scores = bandScores(expectation.modelBand);
        if (scores.length === 0) continue;
        const item = resolved.get(caseId)!;
        const gates: GateBlock = { ...PASSING_GATES };
        for (const [field, value] of Object.entries(expectation.gates ?? {})) {
          const first = Array.isArray(value) ? value[0] : value;
          (gates as Record<string, unknown>)[field] =
            field === "workforceCut" || field === "saleProcess" ? (first ? "reported" : null) : first;
        }
        for (const track of [expectation.track ?? persona.tracks[0].id].flat()) {
          for (const modelScore of scores) {
            const verdict = applyGatePolicy(
              {
                track,
                gates,
                dealbreakersHit: expectation.dealbreakers,
                modelScore,
                pipelineFlags: item.pipelineFlags,
                companyScale: item.definition.expectedExtractions.companyScale,
                employerBoardUrl: isEmployerBoardUrl(item.job.applyUrl),
                postedPay: { min: item.job.compMin, max: item.job.compMax, period: item.job.compPeriod, currency: item.job.compCurrency },
              },
              persona.gatePolicy,
              persona.tracks,
            );
            const label = `${caseId} track=${track} model=${modelScore} final=${verdict.score}`;
            expect(bandMatches(expectation.band, scoreToBand(verdict.score)), label).toBe(true);
            if (expectation.route) {
              const route = computeRoute(verdict.score, item.job.locationEligibility, persona.filterPolicy, undefined, {
                forbidInstant: verdict.forbidInstant,
                strict: item.pipelineFlags.includes("tier:strict"),
                instantMin: verdict.routing.instantMin,
                digestMin: verdict.routing.digestMin,
              });
              expect(route, label).toBe(expectation.route);
            }
            for (const flag of expectation.requiredFlags) {
              expect(verdict.derivedFlags, label).toContain(flag);
            }
            checked += 1;
          }
        }
      }
      expect(checked).toBeGreaterThan(0);
    });
  }
});

describe("grading", () => {
  const output: EnrichmentOutput = {
    track: "main",
    companyScale: "midsize",
    gates: { ...PASSING_GATES, remote: "hybrid_or_onsite", workforceCut: "cut 10% in 2026" },
    dealbreakersHit: [],
    score: 8,
    rationale: "Production forecasting ownership aligns strongly; the office requirement is the decisive adverse fact.",
    flags: ["customer_access"],
  };
  const expectation = (input: Parameters<typeof caseExpectationSchema.parse>[0]) => caseExpectationSchema.parse(input);
  const verdictFor = (out: EnrichmentOutput) =>
    applyGatePolicy(
      {
        track: out.track,
        gates: out.gates,
        dealbreakersHit: out.dealbreakersHit,
        modelScore: out.score,
        pipelineFlags: [],
        companyScale: out.companyScale,
        employerBoardUrl: true,
      },
      examplePersona.gatePolicy,
      examplePersona.tracks,
    );

  it("maps boundary scores to the three canonical bands", () => {
    expect([1, 3, 4, 6, 7, 10].map(scoreToBand)).toEqual(["1-3", "1-3", "4-6", "4-6", "7-10", "7-10"]);
  });

  it("grades the final band, the model band, track, gates, dealbreakers and route", () => {
    const verdict = verdictFor(output);
    expect(verdict.score).toBe(3);
    const grade = gradeEnrichmentOutput({
      expectation: expectation({
        band: "1-3",
        modelBand: "7-10",
        track: "main",
        gates: { remote: "hybrid_or_onsite", workforceCut: true, travel: ["none", "occasional"], orgType: "agency_or_consultancy" },
        route: "none",
      }),
      expectedExtractions: { companyScale: "midsize" },
      output,
      verdict,
      route: "none",
    });
    expect(grade).toMatchObject({
      actualBand: "1-3",
      bandMatch: true,
      actualModelBand: "7-10",
      modelBandMatch: true,
      track: { match: true },
      dealbreakers: { match: true },
      route: { match: true },
    });
    expect(grade.gateChecks.map((check) => [check.field, check.match])).toEqual([
      ["remote", true],
      ["orgType", false],
      ["travel", true],
      ["workforceCut", true],
    ]);
  });

  it("accepts a list of bands and a list of tracks, and grades dealbreakers as an exact set", () => {
    const verdict = verdictFor({ ...output, gates: PASSING_GATES, dealbreakersHit: ["clearance-required"] });
    const grade = gradeEnrichmentOutput({
      expectation: expectation({ band: ["1-3", "4-6"], track: ["main", "none"], note: "either", dealbreakers: [] }),
      expectedExtractions: { companyScale: "midsize" },
      output: { ...output, gates: PASSING_GATES, dealbreakersHit: ["clearance-required"] },
      verdict,
      route: "none",
    });
    expect(grade.bandMatch).toBe(true);
    expect(grade.track.match).toBe(true);
    expect(grade.dealbreakers).toEqual({ expected: [], actual: ["clearance-required"], match: false });
    expect(grade.route.match).toBeNull();
  });

  it("makes flag violations hard failures over model and policy-derived flags", () => {
    const verdict = verdictFor(output);
    const grade = gradeEnrichmentOutput({
      expectation: expectation({
        band: "7-10",
        requiredFlags: ["customer_access", "workforce-cut", "missing_flag"],
        forbiddenFlags: ["remote-hybrid-or-onsite"],
      }),
      expectedExtractions: { companyScale: "large" },
      output,
      verdict,
      route: "none",
    });
    expect(grade.bandMatch).toBe(false);
    expect(grade.hardFailReasons).toEqual([
      "missing_required_flag:missing_flag",
      "present_forbidden_flag:remote-hybrid-or-onsite",
    ]);
    expect(grade.extractionMatches).toEqual({ companyScale: false });
  });

  it("fails every check for a missing output", () => {
    const grade = gradeEnrichmentOutput({
      expectation: expectation({ band: "any", note: "n/a", track: "main", gates: { remote: "remote_ok" } }),
      expectedExtractions: { companyScale: "midsize" },
      output: null,
      verdict: null,
      route: null,
    });
    expect(grade.bandMatch).toBe(false);
    expect(grade.track.match).toBe(false);
    expect(grade.dealbreakers.match).toBe(false);
    expect(grade.gateChecks[0].match).toBe(false);
    expect(grade.hardFailReasons).toEqual(["enrichment_output_missing"]);
  });

  it("requires a note for a loose band", () => {
    expect(() => caseExpectationSchema.parse({ band: ["1-3", "4-6"] })).toThrow(/note/);
    expect(() => caseExpectationSchema.parse({ band: "any" })).toThrow(/note/);
  });

  it("reports modal band, spread, and band flips across repeats", () => {
    expect(reliabilitySummary([2, 3, 7])).toEqual({ min: 2, max: 7, modalBand: "1-3", bandFlip: true });
  });
});

describe("rubric judge parsing", () => {
  it("accepts a strict valid JSON fixture", () => {
    const fixture = readFileSync(resolve(process.cwd(), "evals/enrichment/test-fixtures/judge-valid.json"), "utf8");
    expect(parseJudgeOutput(fixture)).toMatchObject({ decisiveFactorsNamed: 5, scoreConsistency: 5 });
  });

  it("rejects out-of-range dimensions and extra keys", () => {
    const fixture = readFileSync(resolve(process.cwd(), "evals/enrichment/test-fixtures/judge-invalid.json"), "utf8");
    expect(() => parseJudgeOutput(fixture)).toThrow();
  });
});

describe("dry-run call-count math", () => {
  it("counts one enrichment and one judge provider call per case, arm, and repeat", () => {
    const plans = computeCallPlan(
      16,
      [
        { model: "claude-cli:sonnet", effort: null },
        { model: "claude-sonnet-5-5", effort: "medium" },
      ],
      3,
    );
    expect(plans.map((plan) => plan.totalProviderCalls)).toEqual([96, 96]);
    expect(plans[0]).toMatchObject({ enrichmentCalls: 48, judgeCalls: 48 });
  });
});
