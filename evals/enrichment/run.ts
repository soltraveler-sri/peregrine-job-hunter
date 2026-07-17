import { config } from "dotenv";
config({ path: [".env.local", ".env"] });

import { pathToFileURL } from "node:url";
import { loadCaseDefinitions, resolveEnrichmentCase } from "./cases";
import {
  DEFAULT_PERSONA_DIR,
  loadFilePersona,
  loadOperatorPersona,
  validateExpectationCoverage,
} from "./persona";
import { computeCallPlan, printPlan, runEvaluation } from "./runner";
import {
  LLM_EFFORTS,
  modelSupportsEffort,
  resolveLlmConfig,
  type LlmEffort,
  type LlmSlotConfig,
} from "@/llm/model-config";

export interface CliOptions {
  personaDir: string;
  operator: boolean;
  models?: string;
  limit?: number;
  only?: string[];
  repeat: number;
  dryRun: boolean;
  judge?: string;
}

function valueAfter(args: string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value`);
  return value;
}

function positiveInteger(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1)
    throw new Error(`${flag} must be a positive integer`);
  return parsed;
}

export function parseCliArgs(args: string[]): CliOptions {
  const options: CliOptions = {
    personaDir: DEFAULT_PERSONA_DIR,
    operator: false,
    repeat: 1,
    dryRun: false,
  };
  let personaExplicit = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--operator") options.operator = true;
    else if (arg === "--persona") {
      options.personaDir = valueAfter(args, index, arg);
      personaExplicit = true;
      index += 1;
    } else if (arg === "--models") {
      options.models = valueAfter(args, index, arg);
      index += 1;
    } else if (arg === "--judge") {
      options.judge = valueAfter(args, index, arg);
      index += 1;
    } else if (arg === "--limit") {
      options.limit = positiveInteger(valueAfter(args, index, arg), arg);
      index += 1;
    } else if (arg === "--repeat") {
      options.repeat = positiveInteger(valueAfter(args, index, arg), arg);
      index += 1;
    } else if (arg === "--only") {
      options.only = valueAfter(args, index, arg)
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean);
      if (options.only.length === 0) throw new Error("--only requires at least one case id");
      index += 1;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (options.operator && personaExplicit) {
    throw new Error("--operator and --persona are mutually exclusive");
  }
  return options;
}

function parseOneModelSpec(spec: string, defaultEffort: LlmEffort | null): LlmSlotConfig {
  const trimmed = spec.trim();
  if (!trimmed) throw new Error("model spec cannot be empty");
  const lastColon = trimmed.lastIndexOf(":");
  let model = trimmed;
  let effort = defaultEffort;
  if (lastColon > 0) {
    const possibleEffort = trimmed.slice(lastColon + 1);
    if ((LLM_EFFORTS as readonly string[]).includes(possibleEffort)) {
      model = trimmed.slice(0, lastColon);
      effort = possibleEffort as LlmEffort;
    }
  }
  if (!model) throw new Error(`invalid model spec: ${spec}`);
  if (!modelSupportsEffort(model)) effort = null;
  return { model, effort };
}

export function resolveModelArms(spec: string | undefined): LlmSlotConfig[] {
  if (!spec) return [resolveLlmConfig().enrichment];
  return spec.split(",").map((arm) => parseOneModelSpec(arm, null));
}

export function resolveJudge(spec: string | undefined): LlmSlotConfig {
  if (!spec) return resolveLlmConfig().classifier;
  return parseOneModelSpec(spec, null);
}

export async function main(args = process.argv.slice(2)): Promise<void> {
  const options = parseCliArgs(args);
  const definitions = loadCaseDefinitions();
  const persona = options.operator
    ? await loadOperatorPersona()
    : loadFilePersona(options.personaDir);
  validateExpectationCoverage(definitions, persona.expectations);

  let selected = definitions;
  if (options.only) {
    const wanted = new Set(options.only);
    const unknown = options.only.filter((id) => !definitions.some((item) => item.id === id));
    if (unknown.length) throw new Error(`unknown case id(s): ${unknown.join(", ")}`);
    selected = definitions.filter((item) => wanted.has(item.id));
  }
  if (options.limit) selected = selected.slice(0, options.limit);
  const cases = await Promise.all(
    selected.map((item) => resolveEnrichmentCase(item, persona.filterPolicy)),
  );
  const arms = resolveModelArms(options.models);
  const judge = resolveJudge(options.judge);
  printPlan({ persona, cases, arms, judge, repeat: options.repeat });
  if (options.dryRun) return;

  // Keep this check close to execution: dry-run never requires an API key.
  computeCallPlan(cases.length, arms, options.repeat);
  await runEvaluation({ persona, cases, arms, judge, repeat: options.repeat });
}

const invokedDirectly =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
