import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { DEFAULT_FILTER_POLICY, DEFAULT_SENIORITY_POLICY } from "@/core/types";
import { filterPolicySchema, seniorityPolicySchema } from "@/core/types";
import { buildEnrichmentSystemBlocks } from "@/llm/enrich";
import { assertProfileReady, type ReadyProfile } from "@/llm/profile";
import { expectationsFileSchema, type EnrichmentCase, type ExpectationsFile } from "./schemas";

export const DEFAULT_PERSONA_DIR = resolve(process.cwd(), "evals/enrichment/personas/example");
export const PERSONAL_EXPECTATIONS_DIR = resolve(
  process.cwd(),
  "evals/enrichment/personas/personal",
);

export interface EvalPersona {
  id: string;
  mode: "files" | "operator";
  source: string;
  profile: ReadyProfile;
  scoringDirectives: string;
  filterPolicy: typeof DEFAULT_FILTER_POLICY;
  seniorityPolicy: typeof DEFAULT_SENIORITY_POLICY;
  expectations: ExpectationsFile;
  hashes: {
    profileSha256: string;
    scoringDirectivesSha256: string;
    systemBlocksSha256: string;
    filterPolicySha256: string;
    seniorityPolicySha256: string;
  };
}

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function readOptional(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

function readExpectations(dir: string): ExpectationsFile {
  const expectationsPath = resolve(dir, "expectations.json");
  if (!existsSync(expectationsPath)) {
    throw new Error(
      `Missing enrichment expectations: ${expectationsPath}. ` +
        "File personas must include expectations.json; --operator users must create local expectations for their own profile (the public snapshot does not ship them).",
    );
  }
  return expectationsFileSchema.parse(
    JSON.parse(readFileSync(expectationsPath, "utf8")),
  );
}

function withHashes(persona: Omit<EvalPersona, "hashes">): EvalPersona {
  const blocks = buildEnrichmentSystemBlocks(
    persona.profile.markdown,
    persona.scoringDirectives,
  );
  return {
    ...persona,
    hashes: {
      profileSha256: sha256(persona.profile.markdown),
      scoringDirectivesSha256: sha256(persona.scoringDirectives),
      systemBlocksSha256: sha256(JSON.stringify(blocks)),
      filterPolicySha256: sha256(JSON.stringify(persona.filterPolicy)),
      seniorityPolicySha256: sha256(JSON.stringify(persona.seniorityPolicy)),
    },
  };
}

export function validateExpectationCoverage(
  cases: EnrichmentCase[],
  expectations: ExpectationsFile,
): void {
  const caseIds = new Set(cases.map((item) => item.id));
  const expectationIds = new Set(Object.keys(expectations.cases));
  const missing = [...caseIds].filter((id) => !expectationIds.has(id)).sort();
  const unexpected = [...expectationIds].filter((id) => !caseIds.has(id)).sort();
  if (missing.length || unexpected.length) {
    throw new Error(
      `expectation coverage mismatch for ${expectations.persona}: missing=[${missing.join(", ")}] unexpected=[${unexpected.join(", ")}]`,
    );
  }
}

export function loadFilePersona(dir = DEFAULT_PERSONA_DIR): EvalPersona {
  const absolute = resolve(dir);
  const profileMarkdown = readFileSync(resolve(absolute, "profile.md"), "utf8");
  assertProfileReady(profileMarkdown);
  const filterPolicyPath = resolve(absolute, "filter-policy.json");
  const seniorityPolicyPath = resolve(absolute, "seniority-policy.json");
  const profile: ReadyProfile = { markdown: profileMarkdown };
  return withHashes({
    id: basename(absolute),
    mode: "files",
    source: absolute,
    profile,
    scoringDirectives: readOptional(resolve(absolute, "scoring-directives.md")),
    filterPolicy: existsSync(filterPolicyPath)
      ? filterPolicySchema.parse(JSON.parse(readFileSync(filterPolicyPath, "utf8")))
      : DEFAULT_FILTER_POLICY,
    seniorityPolicy: existsSync(seniorityPolicyPath)
      ? seniorityPolicySchema.parse(JSON.parse(readFileSync(seniorityPolicyPath, "utf8")))
      : DEFAULT_SENIORITY_POLICY,
    expectations: readExpectations(absolute),
  });
}

/** DB reads are intentionally isolated here so file-persona dry-runs stay offline. */
export async function loadOperatorPersona(): Promise<EvalPersona> {
  const [{ loadReadyProfile }, settings] = await Promise.all([
    import("@/llm/profile"),
    import("@/core/settings"),
  ]);
  const [profile, filterPolicy, seniorityPolicy, scoringDirectives] =
    await Promise.all([
      loadReadyProfile(),
      settings.getFilterPolicy(),
      settings.getSeniorityPolicy(),
      settings.getScoringDirectives(),
    ]);
  return withHashes({
    id: "personal",
    mode: "operator",
    source: "live DB settings",
    profile,
    scoringDirectives,
    filterPolicy,
    seniorityPolicy,
    expectations: readExpectations(PERSONAL_EXPECTATIONS_DIR),
  });
}

export function buildPersonaSummary(persona: EvalPersona): string {
  const profile = persona.profile.markdown.slice(0, 8_000);
  const directives = persona.scoringDirectives.trim().slice(0, 6_000);
  return directives
    ? `${profile}\n\n# Authoritative scoring directives\n\n${directives}`
    : profile;
}
