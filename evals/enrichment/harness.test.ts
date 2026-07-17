import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import type { EnrichmentOutput } from "@/core/types";
import {
  loadCaseDefinitions,
  resolveEnrichmentCase,
  type ResolvedEnrichmentCase,
} from "./cases";
import { gradeEnrichmentOutput, reliabilitySummary, scoreToBand } from "./grading";
import { parseJudgeOutput } from "./judge";
import {
  loadFilePersona,
  PERSONAL_EXPECTATIONS_DIR,
  validateExpectationCoverage,
} from "./persona";
import { computeCallPlan } from "./runner";
import { expectationsFileSchema } from "./schemas";

const definitions = loadCaseDefinitions();
const examplePersona = loadFilePersona();
let resolvedCases: ResolvedEnrichmentCase[] = [];

beforeAll(async () => {
  resolvedCases = await Promise.all(
    definitions.map((item) => resolveEnrichmentCase(item, examplePersona.filterPolicy)),
  );
});

describe("enrichment eval case loading and resolution", () => {
  it("loads the curated 34-case corpus and resolves every source to exactly one posting", () => {
    expect(definitions).toHaveLength(34);
    expect(resolvedCases).toHaveLength(34);
    expect(new Set(resolvedCases.map((item) => item.definition.id)).size).toBe(34);
    expect(
      resolvedCases.filter((item) => item.fixtureProvenance === "real capture"),
    ).toHaveLength(26);
    expect(resolvedCases.filter((item) => item.fixtureProvenance === "synthetic")).toHaveLength(
      8,
    );
  });

  it("resolves duplicate captured titles with the case's location pattern", () => {
    const northAmerica = resolvedCases.find(
      (item) => item.definition.id === "ashby-linear-product-manager-us",
    );
    const europe = resolvedCases.find(
      (item) => item.definition.id === "ashby-linear-product-manager-europe",
    );
    expect(northAmerica?.job.locations).toContain("North America");
    expect(europe?.job.locations).toContain("Europe");
  });
});

describe("persona expectation validation", () => {
  it("schema-validates public expectations and any local operator expectations", () => {
    expect(() =>
      validateExpectationCoverage(definitions, examplePersona.expectations),
    ).not.toThrow();
    expect(Object.keys(examplePersona.expectations.cases)).toHaveLength(34);

    const localPath = resolve(PERSONAL_EXPECTATIONS_DIR, "expectations.json");
    if (existsSync(localPath)) {
      const local = expectationsFileSchema.parse(JSON.parse(readFileSync(localPath, "utf8")));
      expect(() => validateExpectationCoverage(definitions, local)).not.toThrow();
      expect(Object.keys(local.cases)).toHaveLength(34);
    }
  });

  it("rejects missing and unexpected case ids", () => {
    expect(() =>
      validateExpectationCoverage(definitions, {
        persona: "broken",
        cases: { unexpected: { band: "1-3", requiredFlags: [], forbiddenFlags: [] } },
      }),
    ).toThrow(/missing=.*unexpected=.*unexpected/);
  });
});

describe("band, flag, extraction, and reliability grading", () => {
  const output: EnrichmentOutput = {
    score: 8,
    rationale:
      "Direct operations-user research and end-to-end workflow ownership align strongly.",
    flags: ["customer_access"],
    minPmYearsRequired: 3,
    companyScale: "midsize",
  };

  it("maps boundary scores to the three canonical bands", () => {
    expect([1, 3, 4, 6, 7, 10].map(scoreToBand)).toEqual([
      "1-3",
      "1-3",
      "4-6",
      "4-6",
      "7-10",
      "7-10",
    ]);
  });

  it("makes flag violations hard failures and grades extractions exactly", () => {
    const grade = gradeEnrichmentOutput(
      {
        band: "7-10",
        requiredFlags: ["customer_access", "missing_flag"],
        forbiddenFlags: ["customer_access"],
      },
      { minPmYearsRequired: 2, companyScale: "large" },
      output,
    );
    expect(grade.bandMatch).toBe(true);
    expect(grade.hardFailReasons).toEqual([
      "missing_required_flag:missing_flag",
      "present_forbidden_flag:customer_access",
    ]);
    expect(grade.extractionMatches).toEqual({
      minPmYearsRequired: false,
      companyScale: false,
    });
  });

  it("reports modal band, spread, and band flips across repeats", () => {
    expect(reliabilitySummary([2, 3, 7])).toEqual({
      min: 2,
      max: 7,
      modalBand: "1-3",
      bandFlip: true,
    });
  });
});

describe("rubric judge parsing", () => {
  it("accepts a strict valid JSON fixture", () => {
    const fixture = readFileSync(
      resolve(process.cwd(), "evals/enrichment/test-fixtures/judge-valid.json"),
      "utf8",
    );
    expect(parseJudgeOutput(fixture)).toMatchObject({
      decisiveFactorsNamed: 5,
      scoreConsistency: 5,
    });
  });

  it("rejects out-of-range dimensions and extra keys", () => {
    const fixture = readFileSync(
      resolve(process.cwd(), "evals/enrichment/test-fixtures/judge-invalid.json"),
      "utf8",
    );
    expect(() => parseJudgeOutput(fixture)).toThrow();
  });
});

describe("dry-run call-count math", () => {
  it("counts one enrichment and one judge provider call per case, arm, and repeat", () => {
    const plans = computeCallPlan(
      34,
      [
        { model: "claude-sonnet-5", effort: "high" },
        { model: "claude-haiku-4-5", effort: null },
      ],
      3,
    );
    expect(plans).toEqual([
      {
        arm: { model: "claude-sonnet-5", effort: "high" },
        enrichmentCalls: 102,
        judgeCalls: 102,
        totalProviderCalls: 204,
      },
      {
        arm: { model: "claude-haiku-4-5", effort: null },
        enrichmentCalls: 102,
        judgeCalls: 102,
        totalProviderCalls: 204,
      },
    ]);
  });
});
