import { z } from "zod";
import type { CompanyRecord } from "@/db/schema";
import type { CanonicalJobPostingDraft } from "@/core/types";
import type { BoardAdapter, DetectResult, RawPosting } from "./types";
import { decodeHtmlEntities, fetchJson } from "./http";

/**
 * Greenhouse Job Board API adapter (docs/history/DESIGN.md §5.1).
 * Endpoint: GET https://boards-api.greenhouse.io/v1/boards/{slug}/jobs?content=true
 *
 * Greenhouse exposes no reliable structured workplace data — location is free
 * text (`location.name`, sometimes "; "-separated; offices carry additional
 * names). workplaceType stays "unknown" here; core normalization (§6) owns
 * the inference. `content` arrives HTML-entity-escaped and is decoded.
 */

const ghJobSchema = z
  .object({
    id: z.number(),
    title: z.string().min(1),
    absolute_url: z.string().min(1),
    location: z.object({ name: z.string() }).nullish(),
    offices: z
      .array(z.object({ name: z.string().nullish() }).loose())
      .nullish(),
    content: z.string().nullish(),
    first_published: z.string().nullish(),
    updated_at: z.string().nullish(),
  })
  .loose();

const ghBoardSchema = z.object({ jobs: z.array(z.unknown()) }).loose();

const DIRECT_URL_PATTERN =
  /(?:boards|job-boards)(?:\.eu)?\.greenhouse\.io\/(?:embed\/job_board\?(?:[^#]*&)?for=)?([A-Za-z0-9_-]+)/i;

function toIsoOffset(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return undefined;
  return parsed.toISOString();
}

export const greenhouseAdapter: BoardAdapter = {
  id: "greenhouse",

  async detect(careersUrl: string): Promise<DetectResult | null> {
    const match = careersUrl.match(DIRECT_URL_PATTERN);
    if (!match) return null;
    return {
      atsType: "greenhouse",
      atsSlug: match[1].toLowerCase(),
      confidence: "high",
      method: "direct_url",
    };
  },

  async fetchPostings(company: CompanyRecord): Promise<RawPosting[]> {
    if (!company.atsSlug) throw new Error(`company ${company.name} has no atsSlug`);
    const url = `https://boards-api.greenhouse.io/v1/boards/${company.atsSlug}/jobs?content=true`;
    const body = ghBoardSchema.parse(await fetchJson(url));
    return body.jobs;
  },

  normalize(raw: RawPosting, company: CompanyRecord): CanonicalJobPostingDraft {
    const job = ghJobSchema.parse(raw);

    // location.name may pack several locations as "A; B; C" (GitLab) or
    // "A • B • C" (Figma); offices add more source-provided location strings
    // (e.g. Cloudflare's location.name is literally "Hybrid" with cities in
    // offices).
    const locations: string[] = [];
    for (const part of (job.location?.name ?? "").split(/[;•]/)) {
      const trimmed = part.trim();
      if (trimmed && !locations.includes(trimmed)) locations.push(trimmed);
    }
    for (const office of job.offices ?? []) {
      const name = (office.name ?? "").trim();
      if (name && !locations.includes(name)) locations.push(name);
    }

    return {
      source: "greenhouse",
      companyRef: company.id,
      title: job.title.trim(),
      locations,
      workplaceType: "unknown", // free text only — core normalization's job
      employmentType: "unknown", // not exposed by this API
      descriptionHtml: decodeHtmlEntities(job.content ?? ""),
      applyUrl: job.absolute_url,
      postedAt: toIsoOffset(job.first_published) ?? toIsoOffset(job.updated_at),
      raw,
    };
  },
};
