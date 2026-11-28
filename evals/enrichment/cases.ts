import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { ashbyAdapter } from "@/adapters/ashby";
import { greenhouseAdapter } from "@/adapters/greenhouse";
import { leverAdapter } from "@/adapters/lever";
import { theirstackAdapter } from "@/adapters/theirstack";
import type { RawPosting } from "@/adapters/types";
import { hasDescriptionText } from "@/core/body-rule";
import { detectEmploymentTerms } from "@/core/employment-terms";
import { applyFilter } from "@/core/filter";
import { normalizeJob } from "@/core/normalize";
import type { FilterPolicy } from "@/core/types";
import type { EnrichmentCompanyInput, EnrichmentJobInput } from "@/llm/enrich";
import {
  enrichmentCaseSchema,
  syntheticPostingFixtureSchema,
  type CompanyContext,
  type EnrichmentCase,
} from "./schemas";

export const DEFAULT_CASES_DIR = resolve(process.cwd(), "evals/enrichment/cases");

export interface ResolvedEnrichmentCase {
  definition: EnrichmentCase;
  job: EnrichmentJobInput;
  company: EnrichmentCompanyInput;
  pipelineFlags: string[];
  filterOutcome: string;
  fixtureProvenance: "real capture" | "synthetic";
  fixtureRef: string;
  postingExcerpt: string;
}

function parseJsonFile(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function loadCaseDefinitions(casesDir = DEFAULT_CASES_DIR): EnrichmentCase[] {
  // No corpus yet is a valid state: the harness then has nothing to run.
  if (!existsSync(casesDir)) return [];
  const definitions = readdirSync(casesDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => enrichmentCaseSchema.parse(parseJsonFile(resolve(casesDir, entry.name))))
    .sort((a, b) => a.id.localeCompare(b.id));

  const seen = new Set<string>();
  for (const definition of definitions) {
    if (seen.has(definition.id))
      throw new Error(`duplicate enrichment case id: ${definition.id}`);
    seen.add(definition.id);
  }
  return definitions;
}

function fixtureRows(adapter: string, body: unknown): RawPosting[] {
  if (adapter === "lever") {
    if (!Array.isArray(body)) throw new Error("Lever fixture must be an array");
    return body;
  }
  if (adapter === "theirstack") {
    const rows = (body as { data?: unknown }).data;
    if (!Array.isArray(rows)) throw new Error("TheirStack fixture must contain data[]");
    return rows;
  }
  const rows = (body as { jobs?: unknown }).jobs;
  if (!Array.isArray(rows)) throw new Error(`${adapter} fixture must contain jobs[]`);
  return rows;
}

function fixtureCompany(context: CompanyContext, adapter: string) {
  return {
    id: "00000000-0000-0000-0000-000000000000",
    name: context.name,
    tier: context.tier,
    atsType: adapter,
    atsSlug: context.name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
    industryTags: context.industryTags,
    stage: context.stage,
    notes: context.notes,
  };
}

function normalizeCapturedRow(
  adapter: "ashby" | "greenhouse" | "lever" | "theirstack",
  raw: RawPosting,
  company: CompanyContext,
) {
  if (adapter === "theirstack") {
    const normalized = theirstackAdapter.normalize(raw);
    return { draft: normalized.draft, feedCompanyName: normalized.company.name };
  }
  const fake = fixtureCompany(company, adapter);
  if (adapter === "ashby") {
    return {
      draft: ashbyAdapter.normalize(raw, fake as Parameters<typeof ashbyAdapter.normalize>[1]),
    };
  }
  if (adapter === "greenhouse") {
    return {
      draft: greenhouseAdapter.normalize(
        raw,
        fake as Parameters<typeof greenhouseAdapter.normalize>[1],
      ),
    };
  }
  return {
    draft: leverAdapter.normalize(raw, fake as Parameters<typeof leverAdapter.normalize>[1]),
  };
}

export function stripPostingHtml(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;|&#34;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

async function finalizeResolved(
  definition: EnrichmentCase,
  filterPolicy: FilterPolicy,
  draft: {
    title: string;
    locations: string[];
    workplaceType: EnrichmentJobInput["workplaceType"];
    employmentType: Parameters<typeof applyFilter>[0]["employmentType"];
    compMin?: number | null;
    compMax?: number | null;
    compCurrency?: string | null;
    compPeriod?: string | null;
    descriptionHtml: string;
    applyUrl?: string;
  },
  company: CompanyContext,
  fixtureProvenance: ResolvedEnrichmentCase["fixtureProvenance"],
): Promise<ResolvedEnrichmentCase> {
  // The same deterministic stages, inputs and evidence flags the pipeline
  // gives the scorer (core/pipeline.ts), minus the board and freshness checks
  // a committed fixture cannot have.
  const normalization = await normalizeJob(
    {
      title: draft.title,
      locations: draft.locations,
      workplaceType: draft.workplaceType,
      descriptionHtml: draft.descriptionHtml,
      compCurrency: draft.compCurrency,
    },
    filterPolicy,
  );
  const filter = applyFilter(
    {
      title: draft.title,
      employmentType: draft.employmentType,
      locationEligibility: normalization.locationEligibility,
      descriptionHtml: draft.descriptionHtml,
      workplaceType: draft.workplaceType,
    },
    filterPolicy,
  );
  const evidenceFlags = [
    ...detectEmploymentTerms({
      title: draft.title,
      descriptionHtml: draft.descriptionHtml,
      employmentType: draft.employmentType,
    }),
    ...(hasDescriptionText(draft.descriptionHtml) ? [] : ["no_body"]),
  ];
  return {
    definition,
    job: {
      title: draft.title,
      // Synthetic cases carry no apply URL. An employer-board placeholder keeps
      // the board-verification gate out of the way of a scoring eval, which is
      // measuring calibration rather than verifiability.
      applyUrl: draft.applyUrl ?? "https://boards.greenhouse.io/evalco/jobs/1",
      locations: draft.locations,
      workplaceType: normalization.workplaceType,
      locationEligibility: normalization.locationEligibility,
      compMin: draft.compMin,
      compMax: draft.compMax,
      compCurrency: draft.compCurrency,
      compPeriod: draft.compPeriod ?? null,
      descriptionHtml: draft.descriptionHtml,
    },
    company,
    pipelineFlags: [...filter.flags, ...normalization.locationFlags, ...evidenceFlags],
    filterOutcome: filter.outcome,
    fixtureProvenance,
    fixtureRef: definition.source.fixture,
    postingExcerpt: stripPostingHtml(draft.descriptionHtml).slice(0, 4_000),
  };
}

export async function resolveEnrichmentCase(
  definition: EnrichmentCase,
  filterPolicy: FilterPolicy,
): Promise<ResolvedEnrichmentCase> {
  const fixturePath = resolve(process.cwd(), definition.source.fixture);
  if (definition.source.kind === "synthetic") {
    const fixture = syntheticPostingFixtureSchema.parse(parseJsonFile(fixturePath));
    const titlePattern = new RegExp(definition.source.titlePattern, "i");
    if (!titlePattern.test(fixture.posting.title)) {
      throw new Error(
        `${definition.id}: synthetic title does not match ${definition.source.titlePattern}`,
      );
    }
    return finalizeResolved(
      definition,
      filterPolicy,
      fixture.posting,
      fixture.company,
      "synthetic",
    );
  }

  if (!definition.company) {
    throw new Error(`${definition.id}: captured case is missing company context`);
  }
  const source = definition.source;
  const body = parseJsonFile(fixturePath);
  const rows = fixtureRows(source.adapter, body);
  const titlePattern = new RegExp(source.titlePattern, "i");
  const locationPattern = source.locationPattern
    ? new RegExp(source.locationPattern, "i")
    : null;
  const matches = rows
    .map((raw) => normalizeCapturedRow(source.adapter, raw, definition.company!))
    .filter(({ draft }) => {
      if (!titlePattern.test(draft.title)) return false;
      return !locationPattern || locationPattern.test(draft.locations.join(" | "));
    });

  if (matches.length !== 1) {
    throw new Error(
      `${definition.id}: expected exactly one posting match in ${definition.source.fixture}; found ${matches.length}`,
    );
  }
  const matched = matches[0];
  const context = {
    ...definition.company,
    name: matched.feedCompanyName ?? definition.company.name,
  };
  return finalizeResolved(definition, filterPolicy, matched.draft, context, "real capture");
}
