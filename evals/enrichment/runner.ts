import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { isEmployerBoardUrl } from "@/core/apply-url";
import { computeRoute } from "@/core/routing";
import { applyGatePolicy, type GateVerdict } from "@/core/scoring-gates";
import type { EnrichmentOutput } from "@/core/types";
import { estimateCostMicroUsd, isPricingConfirmed } from "@/llm/caps";
import { enrichJob } from "@/llm/enrich";
import type { LlmSlotConfig } from "@/llm/model-config";
import type { ResolvedEnrichmentCase } from "./cases";
import {
  gradeEnrichmentOutput,
  isBandLabeled,
  reliabilitySummary,
  type OutputGrade,
  type Route,
} from "./grading";
import { JUDGE_SYSTEM_PROMPT, judgeEnrichment } from "./judge";
import { buildPersonaSummary, sha256, type EvalPersona } from "./persona";
import type { CaseExpectation, JudgeOutput } from "./schemas";

export const DEFAULT_RESULTS_DIR = resolve(process.cwd(), "evals/enrichment/results");

export interface ModelCallPlan {
  arm: LlmSlotConfig;
  enrichmentCalls: number;
  judgeCalls: number;
  totalProviderCalls: number;
}

/**
 * One enrichment call and one judge call per case, arm and repeat. Exact for
 * a run in which every call reaches the provider: the parse retry and SDK
 * transport retries are off, and only a deferred enrichment (provider
 * unavailable) skips its judge call.
 */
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
  for (const [key, file] of Object.entries(params.persona.files)) log(`  ${key}: ${file}`);
  log(`Tracks: ${params.persona.tracks.map((track) => track.id).join(", ")}`);
  log(`Profile SHA-256: ${params.persona.hashes.profileSha256}`);
  log(`Scoring directives SHA-256: ${params.persona.hashes.scoringDirectivesSha256}`);
  log(`Enrichment system blocks SHA-256: ${params.persona.hashes.systemBlocksSha256}`);
  log(`Filter policy SHA-256: ${params.persona.hashes.filterPolicySha256}`);
  log(`Tracks SHA-256: ${params.persona.hashes.tracksSha256}`);
  log(`Gate policy SHA-256: ${params.persona.hashes.gatePolicySha256}`);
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
  deferred: boolean;
  expectedBand: CaseExpectation["band"];
  actualBand: OutputGrade["actualBand"];
  score: number | null;
  modelScore: number | null;
  bandMatch: boolean;
  modelBand: { expected: OutputGrade["expectedModelBand"]; actual: OutputGrade["actualModelBand"]; match: boolean | null };
  track: OutputGrade["track"];
  dealbreakers: OutputGrade["dealbreakers"];
  gateChecks: OutputGrade["gateChecks"];
  route: OutputGrade["route"];
  verdict: Pick<GateVerdict, "caps" | "adjustments" | "gateFailed" | "forbidInstant" | "routing" | "summary"> | null;
  expectedFlags: { required: string[]; forbidden: string[] };
  actualFlags: string[];
  missingRequiredFlags: string[];
  presentForbiddenFlags: string[];
  hardFailReasons: string[];
  expectedExtractions: ResolvedEnrichmentCase["definition"]["expectedExtractions"];
  actualExtractions: {
    companyScale: EnrichmentOutput["companyScale"] | null;
  };
  extractionMatches: { companyScale: boolean };
  rationale: string | null;
  programmaticChecks: OutputGrade["programmaticChecks"];
  judge: JudgeOutput | null;
  judgeError?: string;
  tokens: {
    enrichmentIn: number;
    enrichmentOut: number;
    enrichmentCacheRead: number;
    enrichmentCacheCreation: number;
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

/** Every way one iteration departs from its expectation, as short readable strings. */
export function iterationDisagreements(iteration: IterationResult): string[] {
  const reasons: string[] = [];
  const show = (value: unknown) => (Array.isArray(value) ? value.join("|") : String(value));
  if (iteration.deferred) reasons.push("enrichment deferred (provider unavailable)");
  if (isBandLabeled(iteration.expectedBand) && !iteration.bandMatch)
    reasons.push(`band ${show(iteration.expectedBand)} expected, got ${iteration.actualBand ?? "none"} (final ${iteration.score ?? "-"})`);
  if (iteration.modelBand.match === false)
    reasons.push(`model band ${show(iteration.modelBand.expected)} expected, got ${iteration.modelBand.actual ?? "none"} (model ${iteration.modelScore ?? "-"})`);
  if (iteration.track.match === false)
    reasons.push(`track ${show(iteration.track.expected)} expected, got ${iteration.track.actual ?? "none"}`);
  if (!iteration.dealbreakers.match)
    reasons.push(`dealbreakers [${iteration.dealbreakers.expected.join(", ")}] expected, got [${iteration.dealbreakers.actual.join(", ")}]`);
  for (const check of iteration.gateChecks.filter((item) => !item.match))
    reasons.push(`gate ${check.field} ${show(check.expected)} expected, got ${show(check.actual)}`);
  if (iteration.route.match === false)
    reasons.push(`route ${iteration.route.expected} expected, got ${iteration.route.actual ?? "none"}`);
  reasons.push(...iteration.hardFailReasons.filter((reason) => reason !== "enrichment_output_missing" || !iteration.deferred));
  if (!iteration.extractionMatches.companyScale)
    reasons.push(`companyScale ${iteration.expectedExtractions.companyScale} expected, got ${iteration.actualExtractions.companyScale ?? "none"}`);
  if (!iteration.judge) reasons.push(`judge: ${iteration.judgeError ?? "no output"}`);
  return reasons;
}

const MICRO = 1_000_000;

function ratio(items: boolean[]): { accuracy: number | null; correct: number; checked: number } {
  const correct = items.filter(Boolean).length;
  return { accuracy: items.length > 0 ? correct / items.length : null, correct, checked: items.length };
}

function rollup(cases: CaseResult[], armModel: string, judgeModel: string) {
  const iterations = cases.flatMap((item) => item.iterations);
  const bandLabeled = iterations.filter((item) => isBandLabeled(item.expectedBand));
  const hardFails = iterations.filter((item) => item.hardFailReasons.length > 0);
  const judgeScores = iterations.flatMap((item) => (item.judge ? [judgeMean(item.judge)] : []));
  const disagreements = cases
    .filter((item) => item.iterations.some((iteration) => iterationDisagreements(iteration).length > 0))
    .map((item) => item.id);
  const tokens = iterations.reduce(
    (totals, item) => ({
      enrichmentIn: totals.enrichmentIn + item.tokens.enrichmentIn,
      enrichmentOut: totals.enrichmentOut + item.tokens.enrichmentOut,
      enrichmentCacheRead: totals.enrichmentCacheRead + item.tokens.enrichmentCacheRead,
      enrichmentCacheCreation:
        totals.enrichmentCacheCreation + item.tokens.enrichmentCacheCreation,
      judgeIn: totals.judgeIn + item.tokens.judgeIn,
      judgeOut: totals.judgeOut + item.tokens.judgeOut,
    }),
    {
      enrichmentIn: 0,
      enrichmentOut: 0,
      enrichmentCacheRead: 0,
      enrichmentCacheCreation: 0,
      judgeIn: 0,
      judgeOut: 0,
    },
  );
  const band = ratio(bandLabeled.map((item) => item.bandMatch));
  const extraction = ratio(iterations.map((item) => item.extractionMatches.companyScale));
  return {
    caseCount: cases.length,
    generationCount: iterations.length,
    deferredCount: iterations.filter((item) => item.deferred).length,
    bandAccuracy: band.accuracy,
    bandCorrect: band.correct,
    bandLabeled: band.checked,
    modelBand: ratio(iterations.flatMap((item) => (item.modelBand.match === null ? [] : [item.modelBand.match]))),
    track: ratio(iterations.flatMap((item) => (item.track.match === null ? [] : [item.track.match]))),
    dealbreakers: ratio(iterations.map((item) => item.dealbreakers.match)),
    gates: ratio(iterations.flatMap((item) => item.gateChecks.map((check) => check.match))),
    route: ratio(iterations.flatMap((item) => (item.route.match === null ? [] : [item.route.match]))),
    hardFailCount: hardFails.length,
    extractionAccuracy: extraction.accuracy,
    extractionCorrect: extraction.correct,
    extractionChecks: extraction.checked,
    meanJudgeScore:
      judgeScores.length > 0
        ? judgeScores.reduce((sum, value) => sum + value, 0) / judgeScores.length
        : null,
    judgeSuccessCount: judgeScores.length,
    bandFlipCases: cases.filter((item) => item.reliability.bandFlip).map((item) => item.id),
    disagreements,
    tokens,
    cost: buildCost(tokens, armModel, judgeModel, iterations.length),
  };
}

/**
 * Per-arm cost, in USD, derived from summed tokens and the model that produced
 * them (linear in tokens, so summing-then-pricing equals per-call pricing).
 * `claude-cli:*` calls run on the subscription and price at $0.
 *
 * The headline comparison metric is `enrichmentPerUnitUsd`: cost of the arm's
 * own model per generation. The judge is the same model across arms, so its
 * cost is a shared constant and is reported separately.
 */
function buildCost(
  tokens: {
    enrichmentIn: number;
    enrichmentOut: number;
    enrichmentCacheRead: number;
    enrichmentCacheCreation: number;
    judgeIn: number;
    judgeOut: number;
  },
  armModel: string,
  judgeModel: string,
  generationCount: number,
) {
  // Full input volume the model processed, at list price. Anthropic reports
  // cached system-block tokens separately from `enrichmentIn`; folding them in
  // keeps the per-model comparison apples-to-apples (OpenAI's prompt_tokens
  // already includes any cached input, so its cache fields are zero).
  const enrichmentInputTotal =
    tokens.enrichmentIn + tokens.enrichmentCacheRead + tokens.enrichmentCacheCreation;
  const enrichmentMicro = estimateCostMicroUsd(
    armModel,
    enrichmentInputTotal,
    tokens.enrichmentOut,
  );
  const judgeMicro = estimateCostMicroUsd(judgeModel, tokens.judgeIn, tokens.judgeOut);
  const perUnit = generationCount > 0 ? enrichmentMicro / generationCount : 0;
  return {
    enrichmentModel: armModel,
    enrichmentUsd: enrichmentMicro / MICRO,
    enrichmentPerUnitUsd: perUnit / MICRO,
    judgeModel,
    judgeUsd: judgeMicro / MICRO,
    totalUsd: (enrichmentMicro + judgeMicro) / MICRO,
    pricingConfirmed: isPricingConfirmed(armModel),
  };
}

function formatRatio(value: { accuracy: number | null; correct: number; checked: number }): string {
  return value.accuracy === null
    ? "n/a"
    : `${(value.accuracy * 100).toFixed(0)}% (${value.correct}/${value.checked})`;
}

function usd(value: number, estimated: boolean): string {
  return `$${value.toFixed(4)}${estimated ? "*" : ""}`;
}

function printSummary(
  arms: Array<{ label: string; cases: CaseResult[]; rollup: ReturnType<typeof rollup> }>,
  log: (line: string) => void,
  table: (rows: unknown[]) => void,
): void {
  table(
    arms.map((arm) => ({
      arm: arm.label,
      "final band": formatRatio({ accuracy: arm.rollup.bandAccuracy, correct: arm.rollup.bandCorrect, checked: arm.rollup.bandLabeled }),
      "model band": formatRatio(arm.rollup.modelBand),
      track: formatRatio(arm.rollup.track),
      gates: formatRatio(arm.rollup.gates),
      dealbreakers: formatRatio(arm.rollup.dealbreakers),
      route: formatRatio(arm.rollup.route),
      "hard fails": arm.rollup.hardFailCount,
      scale: formatRatio({ accuracy: arm.rollup.extractionAccuracy, correct: arm.rollup.extractionCorrect, checked: arm.rollup.extractionChecks }),
      "mean judge": arm.rollup.meanJudgeScore?.toFixed(2) ?? "n/a",
      "band flips": arm.rollup.bandFlipCases.length,
    })),
  );

  // Per-case readout: what the model found and what the policy made of it.
  for (const arm of arms) {
    table(
      arm.cases.flatMap((item) =>
        item.iterations.map((iteration) => ({
          arm: arm.label,
          case: item.id,
          repeat: iteration.repeat,
          track: iteration.track.actual ?? "-",
          model: iteration.modelScore ?? "-",
          final: iteration.score ?? "-",
          route: iteration.route.actual ?? "-",
          tightest: iteration.verdict?.caps[0] ? `${iteration.verdict.caps[0].cap} (${iteration.verdict.caps[0].reason})` : "-",
          ok: iterationDisagreements(iteration).length === 0 ? "yes" : "NO",
        })),
      ),
    );
  }

  let anyEstimated = false;
  table(
    arms.map((arm) => {
      const cost = arm.rollup.cost;
      if (!cost.pricingConfirmed) anyEstimated = true;
      return {
        arm: arm.label,
        "enrich $/case": usd(cost.enrichmentPerUnitUsd, !cost.pricingConfirmed),
        "enrich $ (arm)": usd(cost.enrichmentUsd, !cost.pricingConfirmed),
        "judge $ (shared)": usd(cost.judgeUsd, false),
        "total $": usd(cost.totalUsd, !cost.pricingConfirmed),
        "enrich in/out tok": `${
          arm.rollup.tokens.enrichmentIn +
          arm.rollup.tokens.enrichmentCacheRead +
          arm.rollup.tokens.enrichmentCacheCreation
        }/${arm.rollup.tokens.enrichmentOut}`,
      };
    }),
  );
  log(
    "Cost basis: list price x full input+output volume, no prompt-cache discount. claude-cli:* calls run on the Claude Code subscription and price at $0.",
  );
  if (anyEstimated) {
    log("* estimated: model pricing is provisional (flip `confirmed: true` in src/llm/caps.ts once verified).");
  }
  for (const arm of arms) {
    const lines = arm.cases.flatMap((item) =>
      item.iterations.flatMap((iteration) => {
        const reasons = iterationDisagreements(iteration);
        return reasons.length ? [`  ${item.id} #${iteration.repeat}: ${reasons.join("; ")}`] : [];
      }),
    );
    log(`${arm.label} disagreements: ${lines.length ? "" : "none"}`);
    for (const line of lines) log(line);
  }
}

export interface RunOptions {
  persona: EvalPersona;
  cases: ResolvedEnrichmentCase[];
  arms: LlmSlotConfig[];
  judge: LlmSlotConfig;
  repeat: number;
  resultsDir?: string;
  log?: (line: string) => void;
  table?: (rows: unknown[]) => void;
}

export class ProviderUnavailableError extends Error {}

export async function runEvaluation(params: RunOptions): Promise<{ resultPath: string; payload: ReturnType<typeof buildPayload> }> {
  const log = params.log ?? console.log;
  const table = params.table ?? ((rows: unknown[]) => console.table(rows));
  const { persona } = params;
  const personaSummary = buildPersonaSummary(persona);
  const arms = [];
  let enrichmentCallsMade = 0;

  for (const arm of params.arms) {
    const caseResults: CaseResult[] = [];
    for (const item of params.cases) {
      const expectation = persona.expectations.cases[item.definition.id];
      const iterations: IterationResult[] = [];
      for (let repeat = 1; repeat <= params.repeat; repeat += 1) {
        log(`[${armLabel(arm)}] ${item.definition.id} #${repeat}`);
        // The production enrichment function, with the same tracks,
        // dealbreakers and location context the enrichment hook passes.
        const enrichment = await enrichJob({
          job: item.job,
          company: item.company,
          flags: item.pipelineFlags,
          profile: persona.profile,
          model: arm.model,
          effort: arm.effort,
          scoringDirectives: persona.scoringDirectives,
          tracks: persona.tracks,
          dealbreakers: persona.gatePolicy.dealbreakers,
          locationContext: persona.locationContext,
          retryOnParseFailure: false,
          providerMaxRetries: 0,
        });
        enrichmentCallsMade += 1;
        const deferred = enrichment.deferred === true;
        if (deferred && enrichmentCallsMade === 1) {
          // The first call already found the provider unavailable (CLI not
          // installed, not logged in, rate-limited): every later call would
          // too. Stop rather than write a result file of empty readings.
          throw new ProviderUnavailableError(
            `${arm.model} is unavailable (see the error above); no result written. For claude-cli:*, check that \`claude\` is installed and logged in.`,
          );
        }
        const output = enrichment.output;
        // The deterministic layer, exactly as the enrichment hook applies it.
        const verdict = output
          ? applyGatePolicy(
              {
                track: output.track,
                gates: output.gates,
                dealbreakersHit: output.dealbreakersHit,
                modelScore: output.score,
                pipelineFlags: item.pipelineFlags,
                modelFlags: output.flags,
                companyScale: output.companyScale,
                employerBoardUrl: isEmployerBoardUrl(item.job.applyUrl) || item.pipelineFlags.includes("live_on_board"),
                postedPay: {
                  min: item.job.compMin,
                  max: item.job.compMax,
                  period: item.job.compPeriod,
                  currency: item.job.compCurrency,
                },
                workplaceType: item.job.workplaceType,
              },
              persona.gatePolicy,
              persona.tracks,
            )
          : null;
        // One reading's route: no double read and no freshness gate.
        const route: Route | null = verdict
          ? computeRoute(verdict.score, item.job.locationEligibility, persona.filterPolicy, undefined, {
              forbidInstant: verdict.forbidInstant,
              strict: item.pipelineFlags.includes("tier:strict"),
              instantMin: verdict.routing.instantMin,
              digestMin: verdict.routing.digestMin,
            })
          : null;
        const grade = gradeEnrichmentOutput({
          expectation,
          expectedExtractions: item.definition.expectedExtractions,
          output,
          verdict,
          route,
        });
        const judged = deferred
          ? null
          : await judgeEnrichment({
              model: params.judge,
              posting: {
                title: item.job.title,
                company: item.company.name,
                locations: item.job.locations,
                excerpt: item.postingExcerpt,
              },
              personaSummary,
              enrichmentOutput: output,
            });
        iterations.push({
          repeat,
          enrichmentOutput: output,
          deferred,
          expectedBand: grade.expectedBand,
          actualBand: grade.actualBand,
          score: verdict?.score ?? null,
          modelScore: output?.score ?? null,
          bandMatch: grade.bandMatch,
          modelBand: { expected: grade.expectedModelBand, actual: grade.actualModelBand, match: grade.modelBandMatch },
          track: grade.track,
          dealbreakers: grade.dealbreakers,
          gateChecks: grade.gateChecks,
          route: grade.route,
          verdict: verdict
            ? {
                caps: verdict.caps,
                adjustments: verdict.adjustments,
                gateFailed: verdict.gateFailed,
                forbidInstant: verdict.forbidInstant,
                routing: verdict.routing,
                summary: verdict.summary,
              }
            : null,
          expectedFlags: {
            required: expectation.requiredFlags,
            forbidden: expectation.forbiddenFlags,
          },
          actualFlags: grade.actualFlags,
          missingRequiredFlags: grade.missingRequiredFlags,
          presentForbiddenFlags: grade.presentForbiddenFlags,
          hardFailReasons: deferred ? ["enrichment_deferred", ...grade.hardFailReasons] : grade.hardFailReasons,
          expectedExtractions: item.definition.expectedExtractions,
          actualExtractions: {
            companyScale: output?.companyScale ?? null,
          },
          extractionMatches: grade.extractionMatches,
          rationale: output?.rationale ?? null,
          programmaticChecks: grade.programmaticChecks,
          judge: judged?.output ?? null,
          ...(judged?.error ? { judgeError: judged.error } : {}),
          ...(deferred ? { judgeError: "skipped: enrichment deferred" } : {}),
          tokens: {
            enrichmentIn: enrichment.tokensIn,
            enrichmentOut: enrichment.tokensOut,
            enrichmentCacheRead: enrichment.cacheReadTokens,
            enrichmentCacheCreation: enrichment.cacheCreationTokens,
            judgeIn: judged?.tokensIn ?? 0,
            judgeOut: judged?.tokensOut ?? 0,
          },
          providerCalls: {
            enrichment: enrichment.providerCalls,
            judge: judged?.providerCalls ?? 0,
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
          iterations.flatMap((iteration) => (iteration.score === null ? [] : [iteration.score])),
        ),
      });
    }
    arms.push({
      label: armLabel(arm),
      model: arm.model,
      effort: arm.effort,
      provenance: {
        enrichmentSystemBlocksSha256: persona.hashes.systemBlocksSha256,
      },
      cases: caseResults,
      rollup: rollup(caseResults, arm.model, params.judge.model),
    });
  }

  const payload = buildPayload(params, personaSummary, arms);
  const resultsDir = params.resultsDir ?? DEFAULT_RESULTS_DIR;
  mkdirSync(resultsDir, { recursive: true });
  const resultPath = resolve(
    resultsDir,
    `${payload.createdAt.replace(/[:.]/g, "-")}-${persona.id}.json`,
  );
  writeFileSync(resultPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  printSummary(arms, log, table);
  log(`Results: ${resultPath}`);
  return { resultPath, payload };
}

function buildPayload<A>(params: RunOptions, personaSummary: string, arms: A[]) {
  return {
    schemaVersion: 2,
    createdAt: new Date().toISOString(),
    configuration: {
      repeat: params.repeat,
      enrichmentParseRetry: false,
      providerTransportRetries: 0,
      judge: params.judge,
      exactProviderCalls: computeCallPlan(params.cases.length, params.arms, params.repeat).reduce(
        (sum, item) => sum + item.totalProviderCalls,
        0,
      ),
    },
    persona: {
      id: params.persona.id,
      mode: params.persona.mode,
      source: params.persona.source,
      files: params.persona.files,
      tracks: params.persona.tracks.map((track) => track.id),
      ...params.persona.hashes,
      summarySha256: sha256(personaSummary),
    },
    provenance: {
      enrichmentSystemBlocksSha256: params.persona.hashes.systemBlocksSha256,
      judgeSystemPromptSha256: sha256(JUDGE_SYSTEM_PROMPT),
    },
    caseIds: params.cases.map((item) => item.definition.id),
    arms,
  };
}
