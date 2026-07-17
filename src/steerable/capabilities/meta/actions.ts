import { z } from "zod";
import type { ActionDeclaration } from "@steerable/core";
import { ATS_TYPES, COMPANY_TIERS } from "@/db/schema";
import { filterPolicySchema, freshnessPolicySchema, llmCapsSchema } from "@/core/types";
import { pollScheduleSchema } from "@/core/poll-schedule";
import { strictZodSchema } from "./schema";

const TRACK_STATUSES = ["saved", "applied", "interviewing", "offer", "rejected"] as const;
const TRIAGE_STATUSES = ["applied", "dismissed", "archived", "new"] as const;
const id = z.uuid();
const surface = z.enum(["intercepts", "job-detail", "watchlist", "letters", "settings", "ops"]);
const companyTier = z.enum(COMPANY_TIERS);
const supportedAts = z.enum(ATS_TYPES).exclude(["unknown"]);

export const trackerCreateApplicationParams = strictZodSchema(z.object({
  title: z.string().trim().min(1).max(200),
  company: z.string().trim().max(160).optional(),
  status: z.enum(TRACK_STATUSES).default("applied"),
  description: z.string().max(20_000).optional(),
}).strict());

export const trackerUpdateApplicationParams = strictZodSchema(z.object({
  id,
  title: z.string().trim().min(1).max(200),
  company: z.string().trim().max(160).optional(),
  status: z.enum(TRACK_STATUSES),
  description: z.string().max(20_000).optional(),
}).strict());

export const trackerSetStageParams = strictZodSchema(z.object({ id, status: z.enum(TRACK_STATUSES) }).strict());
export const trackerDeleteApplicationParams = strictZodSchema(z.object({ id }).strict());
export const jobsSetTrackStatusParams = strictZodSchema(z.object({ id, status: z.enum(TRACK_STATUSES).nullable() }).strict());
export const jobsSetStatusParams = strictZodSchema(z.object({ id, status: z.enum(TRIAGE_STATUSES) }).strict());
export const watchlistAddCompanyParams = strictZodSchema(z.object({ name: z.string().trim().min(1).max(200).optional(), careersUrl: z.url(), tier: companyTier.default("B") }).strict());
export const watchlistUpdateCompanyParams = strictZodSchema(z.object({ id, tier: companyTier, status: z.enum(["active", "paused"]), industryTags: z.array(z.string().trim().min(1).max(100)).max(30) }).strict());
export const watchlistRetryResolveParams = strictZodSchema(z.object({ id, atsType: supportedAts, atsSlug: z.string().trim().min(1).max(200) }).strict());
export const watchlistPromoteCompanyParams = strictZodSchema(z.object({ id, tier: companyTier.default("B") }).strict());
export const watchlistDismissDiscoveredParams = strictZodSchema(z.object({ id }).strict());
export const pollTriggerRunParams = strictZodSchema(z.object({}).strict());
export const settingsSetFreshnessParams = strictZodSchema(freshnessPolicySchema.strict());
export const settingsSetCapsParams = strictZodSchema(llmCapsSchema.strict());
export const settingsSetTimezoneParams = strictZodSchema(z.object({ timezone: z.string().trim().min(1).max(100) }).strict());
export const settingsSetPollScheduleParams = strictZodSchema(pollScheduleSchema.strict());
export const settingsSetFilterPolicyParams = strictZodSchema(filterPolicySchema.strict());
export const settingsUpdateProfileParams = strictZodSchema(z.object({ markdown: z.string() }).strict());
export const navOpenSurfaceParams = strictZodSchema(z.object({ surface }).strict());

export type TrackerCreateApplicationParams = ReturnType<typeof trackerCreateApplicationParams.parse>;
export type TrackerUpdateApplicationParams = ReturnType<typeof trackerUpdateApplicationParams.parse>;
export type TrackerSetStageParams = ReturnType<typeof trackerSetStageParams.parse>;
export type TrackerDeleteApplicationParams = ReturnType<typeof trackerDeleteApplicationParams.parse>;
export type JobsSetTrackStatusParams = ReturnType<typeof jobsSetTrackStatusParams.parse>;
export type JobsSetStatusParams = ReturnType<typeof jobsSetStatusParams.parse>;

export type ActionMeta = Omit<ActionDeclaration<unknown, unknown>, "execute" | "undo">;

const durableWrite = { external: true, cost: "none", sensitive: false } as const;

export const actionMeta = [
  {
    id: "tracker.create_application",
    title: "Create tracked application",
    description: "Creates one manually tracked application card in the isolated Intercepts funnel.",
    params: trackerCreateApplicationParams,
    reads: [],
    writes: ["tracker.applications"],
    risk: "mutating",
    reversibility: { kind: "undoable" },
    effects: durableWrite,
    confirmation: "never",
    preconditions: [],
    guidance: "Use once per role when the user pastes jobs they already applied to. This creates manual funnel cards only; it does not create or modify pipeline jobs. Preserve each role as a separate action in a chain and omit unknown company or description values.",
    examples: [{ user: "I applied to Senior Product Manager at Acme and Staff PM at Orbit yesterday—put both in my tracker", params: { title: "Senior Product Manager", company: "Acme", status: "applied", description: "Applied yesterday" } }],
  },
  {
    id: "tracker.update_application",
    title: "Update tracked application",
    description: "Updates the editable fields of one manually created tracker card.",
    params: trackerUpdateApplicationParams,
    reads: ["tracker.applications"],
    writes: ["tracker.applications"],
    risk: "mutating",
    reversibility: { kind: "undoable" },
    effects: durableWrite,
    confirmation: "never",
    preconditions: [],
    guidance: "Use for a manual tracker card when its title, company, description, or funnel stage needs correction. Do not use for a pipeline job; use jobs.set_track_status to file a pipeline opportunity.",
    examples: [{ user: "Update my Acme card to say Principal Product Manager and note the referral", params: { id: "00000000-0000-4000-8000-000000000001", title: "Principal Product Manager", company: "Acme", status: "applied", description: "Referred by Jordan" } }],
  },
  {
    id: "tracker.set_stage",
    title: "Move tracked application",
    description: "Moves one manually created tracker card to another funnel stage.",
    params: trackerSetStageParams,
    reads: ["tracker.applications"],
    writes: ["tracker.applications"],
    risk: "mutating",
    reversibility: { kind: "undoable" },
    effects: durableWrite,
    confirmation: "never",
    preconditions: [],
    guidance: "Use only for a manually created tracker card. This changes the card's application stage; for a job sourced by the pipeline, use jobs.set_track_status instead.",
    examples: [{ user: "Move my manually added Acme application to interviewing", params: { id: "00000000-0000-4000-8000-000000000001", status: "interviewing" } }],
  },
  {
    id: "tracker.delete_application",
    title: "Delete tracked application",
    description: "Permanently deletes one manually created tracker card after policy confirmation.",
    params: trackerDeleteApplicationParams,
    reads: ["tracker.applications"],
    writes: ["tracker.applications"],
    risk: "destructive",
    reversibility: { kind: "snapshot" },
    effects: durableWrite,
    confirmation: "policy",
    preconditions: [],
    guidance: "Use only when the user wants a manually created tracker card removed, not merely moved or marked rejected. The runtime captures the isolated tracker state before the hard delete so undo can restore the same row ID.",
    examples: [{ user: "Delete the duplicate manual Acme application", params: { id: "00000000-0000-4000-8000-000000000001" } }],
  },
  {
    id: "jobs.set_track_status",
    title: "File pipeline job in funnel",
    description: "Sets or clears the application-funnel stage on one existing pipeline job.",
    params: jobsSetTrackStatusParams,
    reads: ["jobs.track_status"],
    writes: ["jobs.track_status"],
    risk: "mutating",
    reversibility: { kind: "undoable" },
    effects: durableWrite,
    confirmation: "never",
    preconditions: [],
    guidance: "Use for an opportunity already present in the pipeline. Set status to null to remove it from the funnel without deleting or changing the job's pipeline lifecycle. For a manually entered card, use tracker.set_stage.",
    examples: [{ user: "I applied to this pipeline job—file it under applied", params: { id: "00000000-0000-4000-8000-000000000002", status: "applied" } }],
  },
  {
    id: "jobs.set_status",
    title: "Set pipeline job status",
    description: "Marks one pipeline opportunity applied, dismissed, or archived.",
    params: jobsSetStatusParams,
    reads: ["jobs.status"],
    writes: ["jobs.status"],
    risk: "mutating",
    reversibility: { kind: "undoable" },
    effects: durableWrite,
    confirmation: "never",
    preconditions: [],
    guidance: "Use for the pipeline lifecycle status visible in Intercepts and job detail. This is distinct from the application funnel stage: use jobs.set_track_status to file or move a pipeline job on the funnel board.",
    examples: [{ user: "Mark this opportunity dismissed", params: { id: "00000000-0000-4000-8000-000000000002", status: "dismissed" } }],
  },
  {
    id: "watchlist.add_company", title: "Add company to watchlist", description: "Resolves a company ATS and creates a pollable watchlist row.", params: watchlistAddCompanyParams,
    reads: [], writes: ["watchlist.companies"], risk: "mutating", reversibility: { kind: "undoable" }, effects: durableWrite, confirmation: "never", preconditions: [],
    guidance: "Use for one company with a valid careers URL. ATS resolution may make read-only external HTTP requests; undo deletes the inserted company row.", examples: [{ user: "Watch Acme's careers board", params: { name: "Acme", careersUrl: "https://jobs.acme.example", tier: "A" } }],
  },
  {
    id: "watchlist.update_company", title: "Update watchlist company", description: "Updates the tier, active state, and industry tags for a watchlist company.", params: watchlistUpdateCompanyParams,
    reads: ["watchlist.companies"], writes: ["watchlist.companies"], risk: "mutating", reversibility: { kind: "undoable" }, effects: durableWrite, confirmation: "never", preconditions: [],
    guidance: "Use to correct a company’s tier, active/paused status, or tags. Undo restores its prior tier, status, and tags.", examples: [{ user: "Pause Acme and tag it fintech", params: { id: "00000000-0000-4000-8000-000000000003", tier: "A", status: "paused", industryTags: ["fintech"] } }],
  },
  {
    id: "watchlist.retry_resolve", title: "Retry ATS resolution", description: "Re-probes a selected ATS board and updates the company only when it resolves.", params: watchlistRetryResolveParams,
    reads: ["watchlist.companies"], writes: ["watchlist.companies"], risk: "mutating", reversibility: { kind: "undoable" }, effects: durableWrite, confirmation: "never", preconditions: [],
    guidance: "The ATS probe is a read-only external HTTP request; only a successful company-row update is mutated. Undo restores its prior ATS fields, status, and failure count.", examples: [{ user: "Retry Acme as Greenhouse acme", params: { id: "00000000-0000-4000-8000-000000000003", atsType: "greenhouse", atsSlug: "acme" } }],
  },
  {
    id: "watchlist.promote_company", title: "Promote discovered company", description: "Promotes one discovered company into the pollable watchlist.", params: watchlistPromoteCompanyParams,
    reads: ["watchlist.companies"], writes: ["watchlist.companies"], risk: "mutating", reversibility: { kind: "undoable" }, effects: durableWrite, confirmation: "never", preconditions: [],
    guidance: "Use only for a discovered company. Undo restores the prior tier, ATS details, status, and failure count.", examples: [{ user: "Promote Acme to A tier", params: { id: "00000000-0000-4000-8000-000000000003", tier: "A" } }],
  },
  {
    id: "watchlist.dismiss_discovered", title: "Dismiss discovered company", description: "Keeps a discovered company ignored so it does not resurface.", params: watchlistDismissDiscoveredParams,
    reads: ["watchlist.companies"], writes: ["watchlist.companies"], risk: "mutating", reversibility: { kind: "undoable" }, effects: durableWrite, confirmation: "never", preconditions: [],
    guidance: "Use only for a discovered prospect the operator does not want to watch. Undo restores its prior status.", examples: [{ user: "Dismiss this discovered company", params: { id: "00000000-0000-4000-8000-000000000003" } }],
  },
  {
    id: "poll.trigger_run", title: "Run poll now", description: "Runs the real polling pipeline immediately.", params: pollTriggerRunParams,
    reads: ["watchlist.companies", "settings.current"], writes: ["poll.runs", "jobs.pipeline"], risk: "mutating", reversibility: { kind: "irreversible" }, effects: { external: true, cost: "quota", sensitive: false }, confirmation: "policy", preconditions: [],
    guidance: "This spends weekly LLM quota and possibly TheirStack credits, and may fire Slack alerts. It is honestly irreversible and has no undo.", examples: [{ user: "Poll my watchlist now", params: {} }],
  },
  {
    id: "settings.set_freshness", title: "Set freshness policy", description: "Updates the validated ingestion and instant-alert freshness windows.", params: settingsSetFreshnessParams,
    reads: ["settings.current"], writes: ["settings.freshness"], risk: "mutating", reversibility: { kind: "undoable" }, effects: durableWrite, confirmation: "never", preconditions: [], guidance: "Use the structured freshness policy. Undo restores the prior setting value.", examples: [{ user: "Only ingest roles from the last two days", params: { maxIngestAgeHours: 48, instantMaxAgeHours: 24 } }],
  },
  {
    id: "settings.set_caps", title: "Set weekly model caps", description: "Updates validated weekly classifier and enrichment caps.", params: settingsSetCapsParams,
    reads: ["settings.current"], writes: ["settings.llm_caps"], risk: "mutating", reversibility: { kind: "undoable" }, effects: durableWrite, confirmation: "never", preconditions: [], guidance: "Use positive integer weekly caps. Undo restores the prior setting value.", examples: [{ user: "Set weekly caps to 400 and 350", params: { classifierWeekly: 400, enrichmentWeekly: 350 } }],
  },
  {
    id: "settings.set_timezone", title: "Set timezone", description: "Updates the operator timezone.", params: settingsSetTimezoneParams,
    reads: ["settings.current"], writes: ["settings.timezone"], risk: "mutating", reversibility: { kind: "undoable" }, effects: durableWrite, confirmation: "never", preconditions: [], guidance: "Use a valid IANA timezone. Undo restores the prior setting value.", examples: [{ user: "Use New York time", params: { timezone: "America/New_York" } }],
  },
  {
    id: "settings.set_poll_schedule", title: "Set poll schedule", description: "Updates the validated polling window.", params: settingsSetPollScheduleParams,
    reads: ["settings.current"], writes: ["settings.poll_schedule"], risk: "mutating", reversibility: { kind: "undoable" }, effects: durableWrite, confirmation: "never", preconditions: [], guidance: "Use the structured poll-schedule object. Undo restores the prior setting value.", examples: [{ user: "Poll on weekdays 9 to 21 Eastern", params: { businessHoursOnly: true, startHour: 9, endHour: 21, timezone: "America/New_York", weekends: false } }],
  },
  {
    id: "settings.set_filter_policy", title: "Set filter policy", description: "Updates the structured, validated pipeline filter policy.", params: settingsSetFilterPolicyParams,
    reads: ["settings.current"], writes: ["settings.filter_policy"], risk: "mutating", reversibility: { kind: "undoable" }, effects: durableWrite, confirmation: "policy", preconditions: [], guidance: "Use the complete structured filter-policy object, never a JSON string. Undo restores the prior policy value.", examples: [{ user: "Use this filter policy", params: { title: { include: ["product"], hardExclude: [], softExclude: [] }, location: { remoteUs: "eligible", hybridOrOnsiteStates: {}, otherUs: "ineligible", nonUs: "ineligible" }, employmentTypes: ["full_time"], routing: { instantMin: 6, digestMin: 4, exceptionalOnlyMin: 9 } } }],
  },
  {
    id: "settings.update_profile", title: "Update operator profile", description: "Updates the operator profile markdown.", params: settingsUpdateProfileParams,
    reads: ["settings.current"], writes: ["settings.profile"], risk: "mutating", reversibility: { kind: "undoable" }, effects: durableWrite, confirmation: "never", preconditions: [], guidance: "Save profile text without blocking in-progress edits. Undo restores the prior profile value.", examples: [{ user: "Save this profile note", params: { markdown: "Product leader focused on thoughtful tools." } }],
  },
  {
    id: "nav.open_surface", title: "Open dashboard surface", description: "Returns a client navigation directive without mutating server state.", params: navOpenSurfaceParams,
    reads: [], writes: [], risk: "safe", reversibility: { kind: "undoable" }, effects: { external: false, cost: "none", sensitive: false }, confirmation: "never", preconditions: [], guidance: "Navigate to one declared dashboard surface. The executor returns a navigation directive; undo returns a directive for the prior surface. Cover-letter authoring lives on the `letters` surface (the Letter Workspace): a request to draft or write a cover letter for a role routes here so the user can author it from their materials — there is no cover-letter action to call.", examples: [{ user: "Open settings", params: { surface: "settings" } }, { user: "Draft a cover letter for this role", params: { surface: "letters" } }],
  },
] as const satisfies readonly ActionMeta[];
