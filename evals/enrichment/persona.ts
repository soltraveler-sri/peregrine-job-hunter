import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { parseConfigText } from "@/core/config-file";
import {
  DEFAULT_GATE_POLICY,
  mergeGatePolicy,
  parseGatePolicyFile,
  type GatePolicy,
} from "@/core/scoring-gates";
import { DEFAULT_TRACKS, enabledTracks, parseTracksFile, renderTracksBlock, type Track } from "@/core/tracks";
import {
  DEFAULT_FILTER_POLICY,
  DEFAULT_SENIORITY_POLICY,
  filterPolicySchema,
  seniorityPolicySchema,
  type FilterPolicy,
  type SeniorityPolicy,
} from "@/core/types";
import { buildEnrichmentSystemBlocks } from "@/llm/enrich";
import { describeLocationContext } from "@/llm/enrichment-hook";
import { assertProfileReady, type ReadyProfile } from "@/llm/profile";
import {
  expectationsFileSchema,
  personaManifestSchema,
  type EnrichmentCase,
  type ExpectationsFile,
  type PersonaManifest,
} from "./schemas";

export const PERSONAS_DIR = resolve(process.cwd(), "evals/enrichment/personas");
export const DEFAULT_PERSONA_DIR = resolve(PERSONAS_DIR, "example");
/** Local-only expectations for `--operator` mode (gitignored). */
export const PERSONAL_EXPECTATIONS_DIR = resolve(PERSONAS_DIR, "personal");
export const OPERATOR_PERSONA_ID = "personal";

export interface EvalPersona {
  id: string;
  mode: "files" | "operator";
  source: string;
  profile: ReadyProfile;
  scoringDirectives: string;
  filterPolicy: FilterPolicy;
  seniorityPolicy: SeniorityPolicy;
  /** Enabled tracks, most important first, exactly as the enrichment hook passes them. */
  tracks: Track[];
  /** The effective global gate policy (defaults merged with the persona's overrides). */
  gatePolicy: GatePolicy;
  /** The location context the scorer reads, derived from the filter policy as in production. */
  locationContext: string | null;
  expectations: ExpectationsFile;
  /** Where each configuration file was read from (repo-relative), or "default". */
  files: Record<string, string>;
  hashes: {
    profileSha256: string;
    scoringDirectivesSha256: string;
    systemBlocksSha256: string;
    filterPolicySha256: string;
    seniorityPolicySha256: string;
    tracksSha256: string;
    gatePolicySha256: string;
  };
}

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function readExpectations(dir: string): ExpectationsFile {
  const expectationsPath = resolve(dir, "expectations.json");
  if (!existsSync(expectationsPath)) {
    throw new Error(
      `Missing enrichment expectations: ${expectationsPath}. ` +
        "File personas must include expectations.json; --operator mode needs a local expectations file written for the configured candidate (see README).",
    );
  }
  return expectationsFileSchema.parse(JSON.parse(readFileSync(expectationsPath, "utf8")));
}

function withHashes(persona: Omit<EvalPersona, "hashes">): EvalPersona {
  const blocks = buildEnrichmentSystemBlocks({
    profileMarkdown: persona.profile.markdown,
    scoringDirectives: persona.scoringDirectives,
    tracks: persona.tracks,
    dealbreakers: persona.gatePolicy.dealbreakers,
    locationContext: persona.locationContext,
  });
  return {
    ...persona,
    hashes: {
      profileSha256: sha256(persona.profile.markdown),
      scoringDirectivesSha256: sha256(persona.scoringDirectives),
      systemBlocksSha256: sha256(JSON.stringify(blocks)),
      filterPolicySha256: sha256(JSON.stringify(persona.filterPolicy)),
      seniorityPolicySha256: sha256(JSON.stringify(persona.seniorityPolicy)),
      tracksSha256: sha256(JSON.stringify(persona.tracks)),
      gatePolicySha256: sha256(JSON.stringify(persona.gatePolicy)),
    },
  };
}

/** The cases a file persona is graded on: those that list it. */
export function casesForPersona(cases: EnrichmentCase[], personaId: string): EnrichmentCase[] {
  return cases.filter((item) => item.personas.includes(personaId));
}

/**
 * A file persona must carry an expectation for exactly the cases that list
 * it. Operator mode runs the cases its local expectations name, so there the
 * check is only that every named case exists (`subset`).
 */
export function validateExpectationCoverage(
  cases: EnrichmentCase[],
  expectations: ExpectationsFile,
  mode: "exact" | "subset" = "exact",
): void {
  const caseIds = new Set(cases.map((item) => item.id));
  const expectationIds = new Set(Object.keys(expectations.cases));
  const missing = mode === "exact" ? [...caseIds].filter((id) => !expectationIds.has(id)).sort() : [];
  const unexpected = [...expectationIds].filter((id) => !caseIds.has(id)).sort();
  if (missing.length || unexpected.length) {
    throw new Error(
      `expectation coverage mismatch for ${expectations.persona}: missing=[${missing.join(", ")}] unexpected=[${unexpected.join(", ")}]`,
    );
  }
}

const CONVENTIONAL_FILES: Record<keyof PersonaManifest, string> = {
  profile: "profile.md",
  scoringDirectives: "scoring-directives.md",
  tracks: "tracks.json",
  gatePolicy: "gate-policy.json",
  filterPolicy: "filter-policy.json",
  seniorityPolicy: "seniority-policy.json",
};

function readManifest(dir: string): PersonaManifest {
  const path = resolve(dir, "persona.json");
  if (!existsSync(path)) return {};
  return parseConfigText(readFileSync(path, "utf8"), personaManifestSchema, path);
}

/**
 * Resolve one persona file: the manifest's repo-relative path (which must
 * exist), else the conventional name inside the persona directory, else null.
 */
function personaFile(dir: string, manifest: PersonaManifest, key: keyof PersonaManifest): string | null {
  const named = manifest[key];
  if (named) {
    const path = resolve(process.cwd(), named);
    if (!existsSync(path)) throw new Error(`${resolve(dir, "persona.json")}: ${key} file not found: ${named}`);
    return path;
  }
  const conventional = resolve(dir, CONVENTIONAL_FILES[key]);
  return existsSync(conventional) ? conventional : null;
}

function relative(path: string | null): string {
  if (!path) return "default";
  const root = `${process.cwd()}/`;
  return path.startsWith(root) ? path.slice(root.length) : path;
}

export function loadFilePersona(dir = DEFAULT_PERSONA_DIR): EvalPersona {
  const absolute = resolve(dir);
  const manifest = readManifest(absolute);
  const paths = Object.fromEntries(
    (Object.keys(CONVENTIONAL_FILES) as Array<keyof PersonaManifest>).map((key) => [
      key,
      personaFile(absolute, manifest, key),
    ]),
  ) as Record<keyof PersonaManifest, string | null>;
  if (!paths.profile) throw new Error(`${absolute}: no profile (persona.json "profile" or profile.md)`);

  const read = (path: string) => readFileSync(path, "utf8");
  const profileMarkdown = read(paths.profile);
  assertProfileReady(profileMarkdown);
  const filterPolicy = paths.filterPolicy
    ? parseConfigText(read(paths.filterPolicy), filterPolicySchema, relative(paths.filterPolicy))
    : DEFAULT_FILTER_POLICY;
  const tracks = enabledTracks(paths.tracks ? parseTracksFile(read(paths.tracks)) : DEFAULT_TRACKS);
  const gatePolicy = mergeGatePolicy(
    DEFAULT_GATE_POLICY,
    paths.gatePolicy ? parseGatePolicyFile(read(paths.gatePolicy)) : {},
  );

  return withHashes({
    id: basename(absolute),
    mode: "files",
    source: absolute,
    profile: { markdown: profileMarkdown },
    scoringDirectives: paths.scoringDirectives ? read(paths.scoringDirectives) : "",
    filterPolicy,
    seniorityPolicy: paths.seniorityPolicy
      ? parseConfigText(read(paths.seniorityPolicy), seniorityPolicySchema, relative(paths.seniorityPolicy))
      : DEFAULT_SENIORITY_POLICY,
    tracks,
    gatePolicy,
    locationContext: describeLocationContext(filterPolicy),
    expectations: readExpectations(absolute),
    files: Object.fromEntries(Object.entries(paths).map(([key, path]) => [key, relative(path)])),
  });
}

/**
 * The configured candidate, read from the database exactly as the enrichment
 * hook reads it: profile, directives, filter and seniority policy, tracks and
 * gate policy. DB reads are isolated here so file-persona runs stay offline.
 */
export async function loadOperatorPersona(): Promise<EvalPersona> {
  const [{ loadReadyProfile }, settings] = await Promise.all([
    import("@/llm/profile"),
    import("@/core/settings"),
  ]);
  const [profile, filterPolicy, seniorityPolicy, scoringDirectives, tracks, gatePolicy] =
    await Promise.all([
      loadReadyProfile(),
      settings.getFilterPolicy(),
      settings.getSeniorityPolicy(),
      settings.getScoringDirectives(),
      settings.getTracks(),
      settings.getGatePolicy(),
    ]);
  return withHashes({
    id: OPERATOR_PERSONA_ID,
    mode: "operator",
    source: "database settings",
    profile,
    scoringDirectives,
    filterPolicy,
    seniorityPolicy,
    tracks: enabledTracks(tracks),
    gatePolicy,
    locationContext: describeLocationContext(filterPolicy),
    expectations: readExpectations(PERSONAL_EXPECTATIONS_DIR),
    files: { all: "database settings" },
  });
}

/** What the rubric judge is told about the candidate: profile, directives and tracks. */
export function buildPersonaSummary(persona: EvalPersona): string {
  const profile = persona.profile.markdown.slice(0, 8_000);
  const directives = persona.scoringDirectives.trim().slice(0, 6_000);
  const tracks = renderTracksBlock(persona.tracks, persona.gatePolicy.dealbreakers).slice(0, 6_000);
  return [
    profile,
    directives ? `# Authoritative scoring directives\n\n${directives}` : null,
    tracks,
  ]
    .filter(Boolean)
    .join("\n\n");
}
