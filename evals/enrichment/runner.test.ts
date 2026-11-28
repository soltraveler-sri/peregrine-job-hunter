import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The harness end to end with the providers mocked: the scorer goes through
 * the production enrichJob on the claude-cli provider, the judge through
 * claudeCliJsonCall, and the gate policy and routing are applied to the
 * output. No model is called.
 */

const mocks = vi.hoisted(() => ({ runClaudeCli: vi.fn(), claudeCliJsonCall: vi.fn() }));
vi.mock("@/llm/claude-cli", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/llm/claude-cli")>()),
  runClaudeCli: mocks.runClaudeCli,
  claudeCliJsonCall: mocks.claudeCliJsonCall,
}));
vi.mock("@/env", () => ({
  requireEnv: (name: string) => {
    throw new Error(`no API key should be needed here (${name})`);
  },
}));

import { PASSING_GATES } from "@/core/scoring-gates";
import { ClaudeCliError } from "@/llm/claude-cli";
import { loadCaseDefinitions, resolveEnrichmentCase } from "./cases";
import { judgeEnrichment } from "./judge";
import { loadFilePersona } from "./persona";
import { main, parseCliArgs, resolveJudge, resolveModelArms } from "./run";
import { ProviderUnavailableError, runEvaluation } from "./runner";

const cliCall = (text: string) => ({
  text,
  model: "claude-sonnet",
  tokensIn: 100,
  tokensOut: 50,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  notionalCostUsd: 0.01,
  stopReason: "end_turn",
  durationMs: 10,
});

const judgeReply = {
  output: { decisiveFactorsNamed: 4, wordLimitCompliance: 5, scoreConsistency: 4, reasoning: "Fine." },
  reason: null,
  call: cliCall("{}"),
};

const enrichmentReply = (overrides: Record<string, unknown> = {}) =>
  cliCall(
    JSON.stringify({
      track: "main",
      companyScale: "midsize",
      gates: PASSING_GATES,
      dealbreakersHit: [],
      score: 8,
      rationale: "Production forecasting ownership on a remote US team matches the candidate closely.",
      flags: [],
      ...overrides,
    }),
  );

let resultsDir: string;
const quiet = { log: () => undefined, table: () => undefined };

beforeEach(() => {
  mocks.runClaudeCli.mockReset();
  mocks.claudeCliJsonCall.mockReset();
  resultsDir = mkdtempSync(join(tmpdir(), "enrichment-eval-test-"));
});
afterEach(() => rmSync(resultsDir, { recursive: true, force: true }));

async function casesFor(personaDir: string, ids: string[]) {
  const persona = loadFilePersona(personaDir);
  const definitions = loadCaseDefinitions().filter((item) => ids.includes(item.id));
  const cases = await Promise.all(definitions.map((item) => resolveEnrichmentCase(item, persona.filterPolicy)));
  return { persona, cases };
}

describe("runEvaluation on claude-cli (mocked)", () => {
  it("scores through enrichJob, applies the gate policy and routes, and judges on the CLI", async () => {
    const { persona, cases } = await casesFor("evals/enrichment/personas/example", [
      "strong-fit-senior-mle-forecasting",
      "gate-hybrid-onsite",
    ]);
    mocks.runClaudeCli.mockImplementation(async (request: { user: string }) =>
      request.user.includes("Routing Optimization")
        ? enrichmentReply({ gates: { ...PASSING_GATES, remote: "hybrid_or_onsite" } })
        : enrichmentReply(),
    );
    mocks.claudeCliJsonCall.mockResolvedValue(judgeReply);

    const { payload, resultPath } = await runEvaluation({
      persona,
      cases,
      arms: [{ model: "claude-cli:sonnet", effort: null }],
      judge: { model: "claude-cli:haiku", effort: "low" },
      repeat: 1,
      resultsDir,
      ...quiet,
    });

    expect(mocks.runClaudeCli).toHaveBeenCalledTimes(2);
    const scorerRequest = mocks.runClaudeCli.mock.calls[0][0];
    expect(scorerRequest.model).toBe("claude-cli:sonnet");
    // The persona's tracks, dealbreakers and location context reach the scorer.
    expect(scorerRequest.system).toContain("`main`");
    expect(scorerRequest.system).toContain("clearance-required");
    expect(scorerRequest.system).toContain("remoteUs");
    expect(mocks.claudeCliJsonCall).toHaveBeenCalledTimes(2);
    expect(mocks.claudeCliJsonCall.mock.calls[0][0]).toMatchObject({ model: "claude-cli:haiku", effort: "low" });

    const arm = payload.arms[0] as {
      cases: Array<{ id: string; iterations: Array<Record<string, unknown>> }>;
      rollup: { bandCorrect: number; route: { correct: number; checked: number }; cost: { totalUsd: number } };
    };
    const byId = Object.fromEntries(arm.cases.map((item) => [item.id, item.iterations[0]]));
    expect(byId["strong-fit-senior-mle-forecasting"]).toMatchObject({ score: 8, modelScore: 8, route: { actual: "instant", match: true } });
    expect(byId["gate-hybrid-onsite"]).toMatchObject({ score: 3, modelScore: 8, bandMatch: true, route: { actual: "none", match: true } });
    expect(arm.rollup.bandCorrect).toBe(2);
    expect(arm.rollup.route).toMatchObject({ correct: 2, checked: 2 });
    expect(arm.rollup.cost.totalUsd).toBe(0); // subscription calls price at $0
    expect(JSON.parse(readFileSync(resultPath, "utf8")).persona.id).toBe("example");
  });

  it("applies the chosen track's policy and routing on the multi-track persona", async () => {
    const { persona, cases } = await casesFor("evals/enrichment/personas/example-multi-track", [
      "multi-contract-engagement",
    ]);
    mocks.runClaudeCli.mockResolvedValueOnce(
      enrichmentReply({ track: "contract", gates: { ...PASSING_GATES, contractOrTemp: true, hoursPerWeek: 40 } }),
    );
    mocks.claudeCliJsonCall.mockResolvedValue(judgeReply);
    const { payload } = await runEvaluation({
      persona,
      cases,
      arms: [{ model: "claude-cli:sonnet", effort: null }],
      judge: { model: "claude-cli:haiku", effort: null },
      repeat: 1,
      resultsDir,
      ...quiet,
    });
    expect(mocks.runClaudeCli.mock.calls[0][0].system).toContain("`contract`");
    const iteration = (payload.arms[0] as { cases: Array<{ iterations: Array<Record<string, unknown>> }> }).cases[0]
      .iterations[0];
    // No contractOrTemp ceiling on this track, and its own instant bar (9) keeps an 8 in the digest.
    expect(iteration).toMatchObject({ score: 8, track: { actual: "contract", match: true }, route: { actual: "digest" } });
    expect((iteration.verdict as { routing: unknown }).routing).toEqual({ instantMin: 9, digestMin: 6 });
  });

  it("stops before writing results when the first call finds the provider unavailable", async () => {
    const { persona, cases } = await casesFor("evals/enrichment/personas/example", ["strong-fit-senior-mle-forecasting"]);
    mocks.runClaudeCli.mockRejectedValue(new ClaudeCliError("not_logged_in"));
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(
      runEvaluation({
        persona,
        cases,
        arms: [{ model: "claude-cli:sonnet", effort: null }],
        judge: { model: "claude-cli:haiku", effort: null },
        repeat: 1,
        resultsDir,
        ...quiet,
      }),
    ).rejects.toBeInstanceOf(ProviderUnavailableError);
    expect(mocks.claudeCliJsonCall).not.toHaveBeenCalled();
    errors.mockRestore();
  });
});

describe("judge provider routing", () => {
  const request = {
    posting: { title: "t", company: "c", locations: [], excerpt: "" },
    personaSummary: "p",
    enrichmentOutput: null,
  };

  it("routes claude-cli models through claudeCliJsonCall and reports a reply that does not validate", async () => {
    mocks.claudeCliJsonCall.mockResolvedValue({ output: null, reason: "score: too big", call: cliCall("{}") });
    const result = await judgeEnrichment({ ...request, model: { model: "claude-cli:haiku", effort: null } });
    expect(result.output).toBeNull();
    expect(result.error).toMatch(/did not validate: score: too big/);
  });

  it("keeps API models on the Anthropic API (which needs a key) and refuses other providers", async () => {
    const api = await judgeEnrichment({ ...request, model: { model: "claude-haiku-5-5", effort: null } });
    expect(api.error).toMatch(/ANTHROPIC_API_KEY/);
    const other = await judgeEnrichment({ ...request, model: { model: "gpt-6-luna", effort: null } });
    expect(other.error).toMatch(/supports claude-cli/);
    expect(mocks.claudeCliJsonCall).not.toHaveBeenCalled();
  });
});

describe("CLI arguments", () => {
  it("parses claude-cli arms, with and without an effort suffix", () => {
    expect(resolveModelArms("claude-cli:sonnet,claude-cli:opus:high,claude-sonnet-5-5:medium")).toEqual([
      { model: "claude-cli:sonnet", effort: null },
      { model: "claude-cli:opus", effort: "high" },
      { model: "claude-sonnet-5-5", effort: "medium" },
    ]);
    expect(resolveJudge("claude-cli:haiku")).toEqual({ model: "claude-cli:haiku", effort: null });
  });

  it("defaults the judge to the classifier slot", () => {
    expect(resolveJudge(undefined, {})).toEqual({ model: "claude-cli:haiku", effort: "low" });
    expect(resolveJudge(undefined, { LLM_CLASSIFIER_MODEL: "claude-haiku-5-5" }).model).toBe("claude-haiku-5-5");
    expect(resolveModelArms(undefined, {})).toEqual([{ model: "claude-cli:sonnet", effort: "medium" }]);
  });

  it("resolves a bare --persona id under the personas directory", () => {
    expect(parseCliArgs(["--persona", "example-multi-track"]).personaDir).toMatch(
      /evals\/enrichment\/personas\/example-multi-track$/,
    );
    expect(() => parseCliArgs(["--operator", "--persona", "example"])).toThrow(/mutually exclusive/);
  });

  it("dry-runs a persona's own cases without any provider call", async () => {
    const lines: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(String(line)));
    await main(["--persona", "example-multi-track", "--dry-run", "--models", "claude-cli:sonnet"]);
    log.mockRestore();
    expect(lines).toContain("Exact provider calls, all arms: 8");
    expect(mocks.runClaudeCli).not.toHaveBeenCalled();
    await expect(main(["--dry-run", "--only", "no-such-case"])).rejects.toThrow(/not graded under persona example/);
  });
});
