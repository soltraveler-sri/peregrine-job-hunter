import { z } from "zod";
import { companyBlocklistSchema, type CompanyBlocklist } from "./identity";
import { filterPolicySchema, type FilterPolicy } from "./types";

/**
 * The user's targeting and blocklist files (operator/local/targeting.json and
 * operator/local/blocklist.json, or the committed examples), as library
 * functions: parse + validate a file's text, and apply a parsed value to the
 * database. The DB is the runtime source of truth; these push a file into it.
 *
 * targeting.json is a complete filter policy (see filterPolicySchema in
 * core/types.ts): title net, excludes, location, employment types, routing
 * thresholds and sourcing knobs. blocklist.json is a complete company
 * blocklist (names, domains, employer-type patterns); it REPLACES the stored
 * one, defaults included, so keep the marketplaces you still want blocked.
 *
 * A top-level "$comment" key is allowed in either file and ignored.
 */

export class ConfigFileError extends Error {
  constructor(
    readonly file: string,
    readonly problems: string[],
  ) {
    super(`${file} is invalid:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "ConfigFileError";
  }
}

function parseJson(text: string, file: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new ConfigFileError(file, [`not valid JSON: ${error instanceof Error ? error.message : String(error)}`]);
  }
}

function zodProblems(error: z.ZodError): string[] {
  return error.issues.map((issue) => `${issue.path.length ? issue.path.join(".") : "(root)"}: ${issue.message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Keys the schema does not know, which it would otherwise drop silently: a
 * misspelt "hardExlude" must be an error, not a missing exclusion.
 */
function unknownKeys(value: unknown, shape: Record<string, readonly string[] | null>, path = ""): string[] {
  if (!isRecord(value)) return [];
  const known = shape[path];
  if (!known) return [];
  const problems: string[] = [];
  for (const key of Object.keys(value)) {
    if (path === "" && key === "$comment") continue;
    const child = path ? `${path}.${key}` : key;
    if (!known.includes(key)) problems.push(`${child}: unknown key`);
    else problems.push(...unknownKeys(value[key], shape, child));
  }
  return problems;
}

function keysOf(schema: z.ZodObject): string[] {
  return Object.keys(schema.shape);
}

const FILTER_POLICY_SHAPE: Record<string, readonly string[]> = {
  "": keysOf(filterPolicySchema),
  title: keysOf(filterPolicySchema.shape.title),
  location: keysOf(filterPolicySchema.shape.location),
  routing: keysOf(filterPolicySchema.shape.routing),
  sourcing: ["excludeLeadership", "excludeInternships", "minSalaryUsd", "industryDenyIds", "remoteRocketshipPages"],
};

const BLOCKLIST_SHAPE: Record<string, readonly string[]> = {
  "": keysOf(companyBlocklistSchema),
};

/** Cross-field rules the schema cannot express. */
function targetingProblems(policy: FilterPolicy): string[] {
  const problems: string[] = [];
  const include = new Set(policy.title.include.map((t) => t.toLowerCase()));
  for (const term of policy.title.wideNetTerms ?? []) {
    if (!include.has(term.toLowerCase())) problems.push(`title.wideNetTerms: "${term}" must also be in title.include`);
  }
  if (policy.routing.digestMin > policy.routing.instantMin) {
    problems.push("routing.digestMin must not exceed routing.instantMin");
  }
  return problems;
}

/** Parse and validate targeting.json. Throws ConfigFileError listing every problem. */
export function parseTargetingFile(text: string, file = "targeting.json"): FilterPolicy {
  const raw = parseJson(text, file);
  const unknown = unknownKeys(raw, FILTER_POLICY_SHAPE);
  const parsed = filterPolicySchema.safeParse(isRecord(raw) ? { ...raw, $comment: undefined } : raw);
  const problems = [...unknown, ...(parsed.success ? targetingProblems(parsed.data) : zodProblems(parsed.error))];
  if (problems.length > 0 || !parsed.success) throw new ConfigFileError(file, problems);
  return parsed.data;
}

/** The stored filter policy as targeting.json text (for a config pull). */
export function formatTargetingFile(policy: FilterPolicy): string {
  return `${JSON.stringify(filterPolicySchema.parse(policy), null, 2)}\n`;
}

/** Parse and validate blocklist.json. Throws ConfigFileError listing every problem. */
export function parseBlocklistFile(text: string, file = "blocklist.json"): CompanyBlocklist {
  const raw = parseJson(text, file);
  const unknown = unknownKeys(raw, BLOCKLIST_SHAPE);
  const parsed = companyBlocklistSchema.safeParse(isRecord(raw) ? { ...raw, $comment: undefined } : raw);
  const problems = [...unknown];
  if (!parsed.success) problems.push(...zodProblems(parsed.error));
  else {
    parsed.data.patterns.forEach((entry, index) => {
      try {
        new RegExp(entry.pattern, "i");
      } catch {
        problems.push(`patterns.${index}.pattern: not a valid regular expression`);
      }
    });
  }
  if (problems.length > 0 || !parsed.success) throw new ConfigFileError(file, problems);
  return parsed.data;
}

/** The stored blocklist as blocklist.json text (for a config pull). */
export function formatBlocklistFile(blocklist: CompanyBlocklist): string {
  return `${JSON.stringify(companyBlocklistSchema.parse(blocklist), null, 2)}\n`;
}

export interface ApplyTargetingResult {
  /** Whether the stored filter policy changed. */
  policyChanged: boolean;
  /** Managed feed rows whose targeting was regenerated. */
  feedsUpdated: string[];
  /** Whether the weekly trial-terms report (re)started because `wideNetTerms` changed. */
  trialReportStarted: boolean;
}

/**
 * Write the filter policy, then regenerate every managed feed query from it.
 * Idempotent: applying the same policy twice changes nothing the second time.
 * When the trial terms (`title.wideNetTerms`) change to a non-empty set, the
 * weekly trial report restarts from now.
 */
export async function applyTargeting(policy: FilterPolicy, now: Date = new Date()): Promise<ApplyTargetingResult> {
  const validated = filterPolicySchema.parse(policy);
  const { readSetting, writeSetting, deleteSetting, SETTING_KEYS } = await import("./settings");
  const { syncFeedQueriesFromPolicy } = await import("./feeds");
  const { WIDE_NET_REPORT_STARTED_KEY, WIDE_NET_REPORT_LAST_KEY } = await import("@/notify/wide-net-report");

  const prior = await readSetting(SETTING_KEYS.filterPolicy, filterPolicySchema);
  const policyChanged = JSON.stringify(prior) !== JSON.stringify(validated);
  if (policyChanged) await writeSetting(SETTING_KEYS.filterPolicy, filterPolicySchema, validated);

  const trialKey = (p: FilterPolicy | null) =>
    JSON.stringify([...(p?.title.wideNetTerms ?? [])].map((t) => t.toLowerCase()).sort());
  const trialReportStarted =
    (validated.title.wideNetTerms ?? []).length > 0 && trialKey(prior) !== trialKey(validated);
  if (trialReportStarted) {
    await writeSetting(WIDE_NET_REPORT_STARTED_KEY, z.iso.datetime({ offset: true }), now.toISOString());
    await deleteSetting(WIDE_NET_REPORT_LAST_KEY);
  }

  const { updated } = await syncFeedQueriesFromPolicy(validated);
  return { policyChanged, feedsUpdated: updated, trialReportStarted };
}

/** Write the company blocklist (replacing the stored one). Idempotent. Returns whether it changed. */
export async function applyBlocklist(blocklist: CompanyBlocklist): Promise<{ changed: boolean }> {
  const validated = companyBlocklistSchema.parse(blocklist);
  const { readSetting, setCompanyBlocklist, SETTING_KEYS } = await import("./settings");
  const prior = await readSetting(SETTING_KEYS.companyBlocklist, companyBlocklistSchema);
  if (JSON.stringify(prior) === JSON.stringify(validated)) return { changed: false };
  await setCompanyBlocklist(validated);
  return { changed: true };
}
