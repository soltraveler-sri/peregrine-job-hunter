import { z } from "zod";
import { emptyObjectSchema, strictZodSchema } from "./schema";
import type { ReadToolMeta } from "./types";

// Kept local: meta is imported by the browser and must never pull database modules.
const JOB_STATUSES = [
  "new",
  "alerted",
  "digested",
  "applied",
  "dismissed",
  "archived",
] as const;
const JOB_ROUTES = ["instant", "digest", "none"] as const;
const TRACK_STATUSES = ["saved", "applied", "interviewing", "offer", "rejected"] as const;
const COMPANY_STATUSES = [
  "active",
  "paused",
  "resolve_failed",
  "discovered",
  "ignored",
] as const;
const COMPANY_TIERS = ["A", "B", "W"] as const;

export const jobsListOpportunitiesParams = strictZodSchema(
  z
    .object({
      status: z.enum(JOB_STATUSES).optional(),
      route: z.enum(JOB_ROUTES).optional(),
      minScore: z.number().int().min(0).max(10).optional(),
      company: z.string().trim().min(1).max(160).optional(),
      text: z.string().trim().min(1).max(200).optional(),
      limit: z.number().int().min(1).max(50).default(25),
    })
    .strict(),
);

export const jobsGetJobParams = strictZodSchema(z.object({ id: z.uuid() }).strict());

export const trackerListApplicationsParams = strictZodSchema(
  z
    .object({
      stage: z.enum(TRACK_STATUSES).nullable().optional(),
      limit: z.number().int().min(1).max(50).default(25),
    })
    .strict(),
);

export const watchlistListCompaniesParams = strictZodSchema(
  z
    .object({
      status: z.enum(COMPANY_STATUSES).optional(),
      tier: z.enum(COMPANY_TIERS).optional(),
      limit: z.number().int().min(1).max(100).default(50),
    })
    .strict(),
);

export const opsGetPollStatusParams = strictZodSchema(
  z
    .object({
      limit: z.number().int().min(1).max(50).default(10),
    })
    .strict(),
);

export const readToolMeta = [
  {
    id: "jobs.list_opportunities",
    title: "List opportunities",
    description: "Returns a bounded, filtered set of pipeline opportunity summaries.",
    params: jobsListOpportunitiesParams,
    reads: ["jobs.pipeline", "jobs.enrichments"],
    preconditions: [],
    guidance:
      "Use filters to narrow the opportunity board. Results never include raw source payloads or full descriptions.",
    examples: [
      {
        user: "Show high-scoring instant jobs",
        params: { route: "instant", minScore: 7, limit: 20 },
      },
    ],
  },
  {
    id: "jobs.get_job",
    title: "Get opportunity",
    description: "Returns one job and its latest enrichment without its raw source payload.",
    params: jobsGetJobParams,
    reads: ["jobs.pipeline", "jobs.enrichments"],
    preconditions: [],
    guidance: "Use this when a specific job ID is known.",
    examples: [
      { user: "Open this opportunity", params: { id: "00000000-0000-4000-8000-000000000001" } },
    ],
  },
  {
    id: "tracker.list_applications",
    title: "List funnel applications",
    description: "Returns bounded pipeline-filed and manually tracked funnel summaries.",
    params: trackerListApplicationsParams,
    reads: ["jobs.tracking", "tracker.applications"],
    preconditions: [],
    guidance: "Use a stage filter for one funnel column; null means untracked pipeline jobs.",
    examples: [{ user: "Show interviews", params: { stage: "interviewing", limit: 25 } }],
  },
  {
    id: "watchlist.list_companies",
    title: "List companies",
    description: "Returns a bounded watchlist summary by company status or tier.",
    params: watchlistListCompaniesParams,
    reads: ["watchlist.companies"],
    preconditions: [],
    guidance: "Use this for company fleet status, never for ATS writes or resolver retries.",
    examples: [
      {
        user: "Show failing A-tier companies",
        params: { status: "resolve_failed", tier: "A", limit: 25 },
      },
    ],
  },
  {
    id: "ops.get_poll_status",
    title: "Get poll status",
    description: "Returns a bounded recent poll-run telemetry summary.",
    params: opsGetPollStatusParams,
    reads: ["ops.poll_runs"],
    preconditions: [],
    guidance: "Use this for current polling health and recent failures.",
    examples: [{ user: "Show recent poll failures", params: { limit: 10 } }],
  },
  {
    id: "ops.get_usage",
    title: "Get model usage",
    description: "Returns this-week model usage and bounded cost rows against configured caps.",
    params: emptyObjectSchema,
    reads: ["ops.llm_usage", "settings.llm_caps"],
    preconditions: [],
    guidance: "Use this for read-only usage and cost reporting.",
    examples: [{ user: "How much model budget remains?", params: {} }],
  },
  {
    id: "settings.get_settings",
    title: "Get settings",
    description: "Returns the current validated settings snapshot.",
    params: emptyObjectSchema,
    reads: ["settings.current"],
    preconditions: [],
    guidance:
      "Use this before discussing configured filter or seniority policy, caps, freshness, schedule, or timezone.",
    examples: [{ user: "Show the active polling settings", params: {} }],
  },
] as const satisfies readonly ReadToolMeta[];
