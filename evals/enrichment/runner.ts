import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { EnrichmentOutput } from "@/core/types";
import { enrichJob } from "@/llm/enrich";
import type { LlmSlotConfig } from "@/llm/model-config";
import type { ResolvedEnrichmentCase } from "./cases";
import { gradeEnrichmentOutput, reliabilitySummary } from "./grading";
import { judgeEnrichment } from "./judge";
import { buildPersonaSummary, sha256, type EvalPersona } from "./persona";
import type { CaseExpectation, JudgeOutput } from "./schemas";

export interface ModelCallPlan {
  arm: LlmSlotConfig;
  enrichmentCalls: number;
  judgeCalls: number;
  totalProviderCalls: number;
}

export function computeCallPlan(
  caseCount: number,
  arms: LlmSlotConfig[],
  repeat: number,
): ModelCallPlan[] {
  if (!Number.isInteger(caseCount) || caseCount < 0) throw new Error("caseCount must be >= 0");
  if (!Number.isInteger(repeat) || repeat < 1) throw new Error("repeat must be >= 1");
  return arms.map((arm) => {
    const enrichmentCalls = caseCount * repeat;
    const judgeCalls = caseCount * repeat;
    return {
      arm,
      enrichmentCalls,
      judgeCalls,
      totalProviderCalls: enrichmentCalls + judgeCalls,
    };
  });
}

function armLabel(arm: LlmSlotConfig): string {
  return arm.effort ? `${arm.model}:${arm.effort}` : arm.model;
}

export function printPlan(params: {
  persona: EvalPersona;
  cases: ResolvedEnrichmentCase[];
  arms: LlmSlotConfig[];
  judge: LlmSlotConfig;
  repeat: number;
  log?: (line: string) => void;
}): void {
  const log = params.log ?? console.log;
  const plans = computeCallPlan(params.cases.length, params.arms, params.repeat);
  log(`Persona: ${params.persona.id} (${params.persona.mode}; ${params.persona.source})`);
  log(`Profile SHA-256: ${params.persona.hashes.profileSha256}`);
  log(`Scoring directives SHA-256: ${params.persona.hashes.scoringDirectivesSha256}`);
  log(`Enrichment system blocks SHA-256: ${params.persona.hashes.systemBlocksSha256}`);
  log(`Filter policy SHA-256: ${params.persona.hashes.filterPolicySha256}`);
  log(`Seniority policy SHA-256: ${params.persona.hashes.seniorityPolicySha256}`);
  log(`Cases: ${params.cases.length}; repeat: ${params.repeat}`);
  log(`Judge: ${armLabel(params.judge)}`);
  for (const plan of plans) {
    log(
      `Arm ${armLabel(plan.arm)}: enrichment=${plan.enrichmentCalls}, judge=${plan.judgeCalls}, exact provider calls=${plan.totalProviderCalls}`,
    );
  }
  log(
    `Exact provider calls, all arms: ${plans.reduce((sum, plan) => sum + plan.totalProviderCalls, 0)}`,
  );
  for (const item of params.cases) {
    log(
      `  ${item.definition.id} | ${item.job.title} @ ${item.company.name} | ${item.fixtureProvenance}: ${item.fixtureRef}`,
    );
  }
}

interface IterationResult {
  repeat: number;
  enrichmentOutput: EnrichmentOutput | null;
  expectedBand: CaseExpectation["band"];
  actualBand: "1-3" | "4-6" | "7-10" | null;
  score: number | null;
  bandMatch: boolean;
  expectedFlags: { required: string[]; forbidden: string[] };
  actualFlags: string[];
  missingRequiredFlags: string[];
  presentForbiddenFlags: string[];
  hardFailReasons: string[];
  expectedExtractions: ResolvedEnrichmentCase["definition"]["expectedExtractions"];
  actualExtractions: {
    minPmYearsRequired: number | null;
    companyScale: EnrichmentOutput["companyScale"] | null;
  };
  extractionMatches: { minPmYearsRequired: boolean; companyScale: boolean };
  rationale: string | null;
  programmaticChecks: ReturnType<typeof gradeEnrichmentOutput>["programmaticChecks"];
  judge: JudgeOutput | null;
  judgeError?: string;
  tokens: {
    enrichmentIn: number;
    enrichmentOut: number;
    judgeIn: number;
    judgeOut: number;
  };
  providerCalls: { enrichment: number; judge: number };
}

interface CaseResult {
  id: string;
  strata: string[];
  source: {
    fixtureRef: string;
    provenance: ResolvedEnrichmentCase["fixtureProvenance"];
    title: string;
    company: string;
    locations: string[];
    pipelineFlags: string[];
    filterOutcome: string;
  };
  expectation: CaseExpectation;
  iterations: IterationResult[];
  reliability: ReturnType<typeof reliabilitySummary>;
}

function judgeMean(output: JudgeOutput): number {
  return (
    (output.decisiveFactorsNamed + output.wordLimitCompliance + output.scoreConsistency) / 3
  );
}

function rollup(cases: CaseResult[]) {
  const iterations = cases.flatMap((item) => item.iterations);
  const bandLabeled = iterations.filter((item) => item.expectedBand !== "any");
  const hardFails = iterations.filter((item) => item.hardFailReasons.length > 0);
  const extractionChecks = iterations.flatMap((item) => [
    item.extractionMatches.minPmYearsRequired,
    item.extractionMatches.companyScale,
  ]);
  const judgeScores = iterations.flatMap((item) => (item.judge ? [judgeMean(item.judge)] : []));
  const disagreements = cases
    .filter((item) =>
      item.iterations.some(
        (iteration) =>
          (iteration.expectedBand !== "any" && !iteration.bandMatch) ||
          iteration.hardFailReasons.length > 0 ||
          !iteration.extractionMatches.minPmYearsRequired ||
          !iteration.extractionMatches.companyScale ||
          !iteration.judge,
      ),
    )
    .map((item) => item.id);
  return {
    caseCount: cases.length,
    generationCount: iterations.length,
    bandAccuracy:
      bandLabeled.length > 0
        ? bandLabeled.filter((item) => item.bandMatch).length / bandLabeled.length
        : null,
    bandCorrect: bandLabeled.filter((item) => item.bandMatch).length,
    bandLabeled: bandLabeled.length,
    hardFailCount: hardFails.length,
    extractionAccuracy:
      extractionChecks.length > 0
        ? extractionChecks.filter(Boolean).length / extractionChecks.length
        : null,
    extractionCorrect: extractionChecks.filter(Boolean).length,
    extractionChecks: extractionChecks.length,
    meanJudgeScore:
      judgeScores.length > 0
        ? judgeScores.reduce((sum, value) => sum + value, 0) / judgeScores.length
        : null,
    judgeSuccessCount: judgeScores.length,
    bandFlipCases: cases.filter((item) => item.reliability.bandFlip).map((item) => item.id),
    disagreements,
    tokens: iterations.reduce(
      (totals, item) => ({
        enrichmentIn: totals.enrichmentIn + item.tokens.enrichmentIn,
        enrichmentOut: totals.enrichmentOut + item.tokens.enrichmentOut,
        judgeIn: totals.judgeIn + item.tokens.judgeIn,
        judgeOut: totals.judgeOut + item.tokens.judgeOut,
      }),
      { enrichmentIn: 0, enrichmentOut: 0, judgeIn: 0, judgeOut: 0 },
    ),
  };
}

function formatPercent(value: number | null): string {
  return value === null ? "n/a" : `${(value * 100).toFixed(1)}%`;
}

function printSummary(arms: Array<{ label: string; rollup: ReturnType<typeof rollup> }>): void {
  const rows = arms.map((arm) => ({
    arm: arm.label,
    "band accuracy": `${formatPercent(arm.rollup.bandAccuracy)} (${arm.rollup.bandCorrect}/${arm.rollup.bandLabeled})`,
    "hard fails": arm.rollup.hardFailCount,
    "extraction accuracy": `${formatPercent(arm.rollup.extractionAccuracy)} (${arm.rollup.extractionCorrect}/${arm.rollup.extractionChecks})`,
    "mean judge": arm.rollup.meanJudgeScore?.toFixed(2) ?? "n/a",
    "band flips": arm.rollup.bandFlipCases.length,
  }));
  console.table(rows);
  for (const arm of arms) {
    console.log(
      `${arm.label} disagreements: ${arm.rollup.disagreements.length ? arm.rollup.disagreements.join(", ") : "none"}`,
    );
  }
}

export async function runEvaluation(params: {
  persona: EvalPersona;
  cases: ResolvedEnrichmentCase[];
  arms: LlmSlotConfig[];
  judge: LlmSlotConfig;
  repeat: number;
}): Promise<{ resultPath: string }> {
  const personaSummary = buildPersonaSummary(params.persona);
  const arms = [];

  for (const arm of params.arms) {
    const caseResults: CaseResult[] = [];
    for (const item of params.cases) {
      const expectation = params.persona.expectations.cases[item.definition.id];
      const iterations: IterationResult[] = [];
      for (let repeat = 1; repeat <= params.repeat; repeat += 1) {
        const enrichment = await enrichJob({
          job: item.job,
          company: item.company,
          flags: item.pipelineFlags,
          profile: params.persona.profile,
          model: arm.model,
          effort: arm.effort,
          scoringDirectives: params.persona.scoringDirectives,
          retryOnParseFailure: false,
          providerMaxRetries: 0,
        });
        const grade = gradeEnrichmentOutput(
          expectation,
          item.definition.expectedExtractions,
          enrichment.output,
        );
        const judged = await judgeEnrichment({
          model: params.judge,
          posting: {
            title: item.job.title,
            company: item.company.name,
            locations: item.job.locations,
            excerpt: item.postingExcerpt,
          },
          personaSummary,
          enrichmentOutput: enrichment.output,
        });
        iterations.push({
          repeat,
          enrichmentOutput: enrichment.output,
          expectedBand: grade.expectedBand,
          actualBand: grade.actualBand,
          score: enrichment.output?.score ?? null,
          bandMatch: grade.bandMatch,
          expectedFlags: {
            required: expectation.requiredFlags,
            forbidden: expectation.forbiddenFlags,
          },
          actualFlags: enrichment.output?.flags ?? [],
          missingRequiredFlags: grade.missingRequiredFlags,
          presentForbiddenFlags: grade.presentForbiddenFlags,
          hardFailReasons: grade.hardFailReasons,
          expectedExtractions: item.definition.expectedExtractions,
          actualExtractions: {
            minPmYearsRequired: enrichment.output?.minPmYearsRequired ?? null,
            companyScale: enrichment.output?.companyScale ?? null,
          },
          extractionMatches: grade.extractionMatches,
          rationale: enrichment.output?.rationale ?? null,
          programmaticChecks: grade.programmaticChecks,
          judge: judged.output,
          ...(judged.error ? { judgeError: judged.error } : {}),
          tokens: {
            enrichmentIn: enrichment.tokensIn,
            enrichmentOut: enrichment.tokensOut,
            judgeIn: judged.tokensIn,
            judgeOut: judged.tokensOut,
          },
          providerCalls: {
            enrichment: enrichment.providerCalls,
            judge: judged.providerCalls,
          },
        });
      }
      caseResults.push({
        id: item.definition.id,
        strata: item.definition.strata,
        source: {
          fixtureRef: item.fixtureRef,
          provenance: item.fixtureProvenance,
          title: item.job.title,
          company: item.company.name,
          locations: item.job.locations,
          pipelineFlags: item.pipelineFlags,
          filterOutcome: item.filterOutcome,
        },
        expectation,
        iterations,
        reliability: reliabilitySummary(
          iterations.flatMap((iteration) =>
            iteration.score === null ? [] : [iteration.score],
          ),
        ),
      });
    }
    arms.push({
      label: armLabel(arm),
      model: arm.model,
      effort: arm.effort,
      provenance: {
        enrichmentSystemBlocksSha256: params.persona.hashes.systemBlocksSha256,
      },
      cases: caseResults,
      rollup: rollup(caseResults),
    });
  }

  const createdAt = new Date().toISOString();
  const payload = {
    schemaVersion: 1,
    createdAt,
    configuration: {
      repeat: params.repeat,
      enrichmentParseRetry: false,
      providerTransportRetries: 0,
      judge: params.judge,
      exactProviderCalls: computeCallPlan(
        params.cases.length,
        params.arms,
        params.repeat,
      ).reduce((sum, item) => sum + item.totalProviderCalls, 0),
    },
    persona: {
      id: params.persona.id,
      mode: params.persona.mode,
      source: params.persona.source,
      ...params.persona.hashes,
      summarySha256: sha256(personaSummary),
    },
    provenance: {
      enrichmentSystemBlocksSha256: params.persona.hashes.systemBlocksSha256,
      judgeSystemPromptSha256: sha256((await import("./judge")).JUDGE_SYSTEM_PROMPT),
    },
    caseIds: params.cases.map((item) => item.definition.id),
    arms,
  };
  const resultsDir = resolve(process.cwd(), "evals/enrichment/results");
  mkdirSync(resultsDir, { recursive: true });
  const resultPath = resolve(resultsDir, `${createdAt.replace(/[:.]/g, "-")}.json`);
  writeFileSync(resultPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  printSummary(arms);
  console.log(`Results: ${resultPath}`);
  return { resultPath };
}
