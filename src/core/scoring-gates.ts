import { z } from "zod";
import { annualizePay, formatAnnualPay, PAY_PERIODS } from "./pay";
import { parseConfigText } from "./config-file";
import type { Track, TrackRouting } from "./tracks";

/**
 * Gates-first scoring.
 *
 * A single free score from the model tends to name a disqualifying fact in
 * its rationale and then score the posting highly anyway. So the model does
 * two separate jobs, in this order (declaration order is generation order for
 * structured output):
 *
 *   1. it READS the posting and records typed findings of fact (the gate
 *      block below, the track, the dealbreakers that apply);
 *   2. only then does it emit a fit score.
 *
 * This module then DECIDES what those findings are worth. Every consequence is
 * data in `GatePolicy`, which is DB-backed and editable, with permissive
 * defaults; nothing here is tuned to one kind of job or one candidate. A track
 * may override parts of the policy for the postings it claims.
 *
 * Pure: no I/O, no clock, no randomness. The same findings and the same
 * policy always give the same verdict.
 */

// ---------------------------------------------------------------------------
// Gate vocabulary (the typed fields the model fills)
// ---------------------------------------------------------------------------

/**
 * Where the holder must be, relative to the candidate's own location as the
 * profile and targeting state it:
 *   remote_ok             remote work the candidate can do from where they are;
 *   residency_restricted  remote, but only for residents of a region the
 *                         candidate is not in;
 *   hybrid_or_onsite      a named office the holder must attend;
 *   outside_region        the role is in a country or region the candidate
 *                         is not targeting at all;
 *   unclear               the posting does not say.
 */
export const REMOTE_GATES = [
  "remote_ok",
  "residency_restricted",
  "hybrid_or_onsite",
  "outside_region",
  "unclear",
] as const;
export type RemoteGate = (typeof REMOTE_GATES)[number];

/** Who the work is for, and what kind of organisation employs the holder. */
export const ORG_GATES = [
  "in_house",
  "agency_or_consultancy",
  "staffing_single_client",
  "staffing_multi_client",
  "marketplace",
  "public_sector",
  "nonprofit",
  "education",
  "unclear",
] as const;
export type OrgGate = (typeof ORG_GATES)[number];

export const LEADERSHIP_GATES = ["ic", "manager_of_people", "director_plus"] as const;
export type LeadershipGate = (typeof LEADERSHIP_GATES)[number];

export const OWNERSHIP_GATES = ["independent", "public", "pe_lean_cut", "pe_other", "unknown"] as const;
export type OwnershipGate = (typeof OWNERSHIP_GATES)[number];

export const TRAVEL_GATES = ["none", "occasional", "regular", "unclear"] as const;
export type TravelGate = (typeof TRAVEL_GATES)[number];

/** Boolean findings a policy can cap on. */
export const CAPPABLE_FINDINGS = ["extremeHoursSignal", "contractOrTemp"] as const;
export type CappableFinding = (typeof CAPPABLE_FINDINGS)[number];

const FINDING_REASONS: Record<CappableFinding, string> = {
  extremeHoursSignal: "extreme-hours signal",
  contractOrTemp: "contract or temporary engagement",
};

// ---------------------------------------------------------------------------
// The model's gate block
// ---------------------------------------------------------------------------

export const gateBlockSchema = z.object({
  remote: z.enum(REMOTE_GATES),
  orgType: z.enum(ORG_GATES),
  leadership: z.enum(LEADERSHIP_GATES),
  ownership: z.enum(OWNERSHIP_GATES),
  /** A recent workforce reduction at the employer, summarised. Null when none is known. */
  workforceCut: z.string().nullable(),
  /** A reported sale process or pending acquisition. Null when none is known. */
  saleProcess: z.string().nullable(),
  travel: z.enum(TRAVEL_GATES),
  /** Credible signs of routinely extreme hours ("always on", "no life", crunch culture). */
  extremeHoursSignal: z.boolean(),
  /** A contract, temporary, fixed-term or freelance engagement rather than an open-ended job. */
  contractOrTemp: z.boolean(),
  /** Weekly hours when the posting states them. Null otherwise. */
  hoursPerWeek: z.number().nullable(),
  /** Stated pay, as written. Null when the posting states none. */
  payMin: z.number().nullable(),
  payMax: z.number().nullable(),
  payPeriod: z.enum(PAY_PERIODS).nullable(),
});

export type GateBlock = z.infer<typeof gateBlockSchema>;

/**
 * A gate block in which nothing is adverse. Tests and fixtures spread over it
 * and override only the field under test.
 */
export const PASSING_GATES: GateBlock = {
  remote: "remote_ok",
  orgType: "in_house",
  leadership: "ic",
  ownership: "independent",
  workforceCut: null,
  saleProcess: null,
  travel: "none",
  extremeHoursSignal: false,
  contractOrTemp: false,
  hoursPerWeek: null,
  payMin: null,
  payMax: null,
  payPeriod: null,
};

// ---------------------------------------------------------------------------
// Dealbreakers
// ---------------------------------------------------------------------------

export const DEALBREAKER_ID_PATTERN = /^[a-z0-9][a-z0-9-_]{0,47}$/;

/**
 * A condition the user never wants, described in words the model checks the
 * posting against. `fail` collapses the score to `hardFailScore`; `cap` holds
 * it at `cap`. Global dealbreakers live in the gate policy; a track may add
 * its own.
 */
export const dealbreakerSchema = z
  .strictObject({
    id: z.string().regex(DEALBREAKER_ID_PATTERN, "lowercase letters, digits, '-' or '_', at most 48 characters"),
    description: z.string().min(1).max(400),
    effect: z.enum(["fail", "cap"]),
    cap: z.number().int().min(1).max(10).optional(),
  })
  .refine((d) => d.effect !== "cap" || d.cap !== undefined, {
    message: "a dealbreaker with effect \"cap\" needs a cap (1-10)",
    path: ["cap"],
  });

export type Dealbreaker = z.infer<typeof dealbreakerSchema>;

const uniqueDealbreakerIds = (list: readonly Dealbreaker[], ctx: z.RefinementCtx) => {
  const seen = new Set<string>();
  list.forEach((d, index) => {
    if (seen.has(d.id)) ctx.addIssue({ code: "custom", message: `duplicate dealbreaker id "${d.id}"`, path: [index, "id"] });
    seen.add(d.id);
  });
};

export const dealbreakerListSchema = z.array(dealbreakerSchema).max(30).superRefine(uniqueDealbreakerIds);

// ---------------------------------------------------------------------------
// Policy (DB-backed data, not code)
// ---------------------------------------------------------------------------

const capValue = z.number().int().min(1).max(10);
const deltaValue = z.number().int().min(-9).max(0);

const DEFAULT_REMOTE_CAPS: Partial<Record<RemoteGate, number>> = {
  hybrid_or_onsite: 3,
  residency_restricted: 3,
  outside_region: 3,
  unclear: 5,
};

/**
 * The full policy. Every field has a default, so `{}` parses to the shipped
 * policy and a stored row only needs the fields a user changed.
 */
export const gatePolicySchema = z.object({
  /** Score a failed gate collapses to. Keep it below the digest threshold so a fail is stored but silent. */
  hardFailScore: capValue.default(3),
  /** Ceiling for a posting that fits no track. Null means `hardFailScore`. */
  noTrackCap: capValue.nullable().default(null),
  /**
   * Ceilings keyed by the remote finding. The defaults suit a remote-seeking
   * candidate; a candidate happy to commute removes `hybrid_or_onsite`
   * (set it to null in an override).
   */
  remoteCaps: z.partialRecord(z.enum(REMOTE_GATES), capValue).default(DEFAULT_REMOTE_CAPS),
  /** Ceilings keyed by org type. */
  orgTypeCaps: z.partialRecord(z.enum(ORG_GATES), capValue).default({ marketplace: 3 }),
  /** Ceilings keyed by leadership scope. */
  leadershipCaps: z.partialRecord(z.enum(LEADERSHIP_GATES), capValue).default({}),
  /** Ceilings keyed by required travel. */
  travelCaps: z.partialRecord(z.enum(TRAVEL_GATES), capValue).default({ regular: 5 }),
  /** Ceilings applied when a boolean finding is true. */
  findingCaps: z.partialRecord(z.enum(CAPPABLE_FINDINGS), capValue).default({}),
  /**
   * Ceilings keyed by a pipeline title-flag prefix (`<prefix>:<term>`), for
   * title terms the targeting file flags rather than excludes.
   */
  titleFlagCaps: z.record(z.string().min(1), capValue).default({}),
  /** Majority ownership by a private-equity owner known for cost cutting. */
  peLeanCutDelta: deltaValue.default(-1),
  /** A recent workforce reduction. Never a gate, only an adjustment. */
  workforceCutDelta: deltaValue.default(-1),
  /** A reported sale process or pending acquisition. Never a gate. */
  saleProcessDelta: deltaValue.default(-1),
  /** Floor on the workforce-cut and sale-process adjustments together. */
  healthEventsFloor: deltaValue.default(-1),
  /** Floor on every ownership and health adjustment combined. */
  healthDeltaFloor: deltaValue.default(-2),
  /** Annual USD pay floor. A stated range whose top is under it is held at `belowFloorCap`. */
  payFloor: z
    .object({
      annualUsd: z.number().positive().nullable().default(null),
      belowFloorCap: capValue.default(4),
    })
    .default({ annualUsd: null, belowFloorCap: 4 }),
  /**
   * A posting with no employer-board URL behind it never routes instant.
   * Optionally also capped here; null means no cap.
   */
  unverifiedLiveCap: capValue.nullable().default(null),
  /** Global dealbreakers, checked on every posting whatever its track. */
  dealbreakers: dealbreakerListSchema.default([]),
});

export type GatePolicy = z.infer<typeof gatePolicySchema>;

export const DEFAULT_GATE_POLICY: GatePolicy = gatePolicySchema.parse({});

const capOverride = capValue.nullable();

/**
 * What a user writes in `gate-policy.json`, and what a track writes in its
 * `policy`: only the fields that change. Strict, so a misspelt key is an error
 * rather than a silent no-op. In a keyed ceiling map, `null` removes a
 * default ceiling.
 */
export const gatePolicyOverridesSchema = z.strictObject({
  hardFailScore: capValue.optional(),
  noTrackCap: capValue.nullable().optional(),
  remoteCaps: z.partialRecord(z.enum(REMOTE_GATES), capOverride).optional(),
  orgTypeCaps: z.partialRecord(z.enum(ORG_GATES), capOverride).optional(),
  leadershipCaps: z.partialRecord(z.enum(LEADERSHIP_GATES), capOverride).optional(),
  travelCaps: z.partialRecord(z.enum(TRAVEL_GATES), capOverride).optional(),
  findingCaps: z.partialRecord(z.enum(CAPPABLE_FINDINGS), capOverride).optional(),
  titleFlagCaps: z.record(z.string().min(1), capOverride).optional(),
  peLeanCutDelta: deltaValue.optional(),
  workforceCutDelta: deltaValue.optional(),
  saleProcessDelta: deltaValue.optional(),
  healthEventsFloor: deltaValue.optional(),
  healthDeltaFloor: deltaValue.optional(),
  payFloor: z
    .strictObject({
      annualUsd: z.number().positive().nullable().optional(),
      belowFloorCap: capValue.optional(),
    })
    .optional(),
  unverifiedLiveCap: capValue.nullable().optional(),
  dealbreakers: dealbreakerListSchema.optional(),
});

export type GatePolicyOverrides = z.infer<typeof gatePolicyOverridesSchema>;

/**
 * The part of the policy a track may override. The fail score, the no-track
 * ceiling and the global dealbreakers stay global; a track has its own
 * `dealbreakers` list instead.
 */
export const trackPolicyOverridesSchema = gatePolicyOverridesSchema.omit({
  hardFailScore: true,
  noTrackCap: true,
  dealbreakers: true,
});

export type TrackPolicyOverrides = z.infer<typeof trackPolicyOverridesSchema>;

const KEYED_CAP_FIELDS = [
  "remoteCaps",
  "orgTypeCaps",
  "leadershipCaps",
  "travelCaps",
  "findingCaps",
  "titleFlagCaps",
] as const;

function mergeKeyed(
  base: Record<string, number | undefined>,
  override: Record<string, number | null | undefined> | undefined,
): Record<string, number> {
  const merged: Record<string, number> = {};
  for (const [key, value] of Object.entries({ ...base, ...(override ?? {}) })) {
    if (typeof value === "number") merged[key] = value;
  }
  return merged;
}

/**
 * `base` with `overrides` applied: scalars replace, keyed ceiling maps merge
 * key by key (null removes a key), `payFloor` merges field by field, and a
 * dealbreaker list replaces the base list. Never mutates either argument.
 */
export function mergeGatePolicy(base: GatePolicy, overrides: GatePolicyOverrides | TrackPolicyOverrides | undefined | null): GatePolicy {
  if (!overrides) return base;
  const merged: GatePolicy = { ...base, payFloor: { ...base.payFloor } };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) continue;
    if ((KEYED_CAP_FIELDS as readonly string[]).includes(key)) {
      const field = key as (typeof KEYED_CAP_FIELDS)[number];
      (merged as Record<string, unknown>)[field] = mergeKeyed(
        base[field] as Record<string, number | undefined>,
        value as Record<string, number | null>,
      );
    } else if (key === "payFloor") {
      const floor = value as NonNullable<GatePolicyOverrides["payFloor"]>;
      merged.payFloor = {
        annualUsd: floor.annualUsd === undefined ? base.payFloor.annualUsd : floor.annualUsd,
        belowFloorCap: floor.belowFloorCap ?? base.payFloor.belowFloorCap,
      };
    } else {
      (merged as Record<string, unknown>)[key] = value;
    }
  }
  return merged;
}

/** Validate `gate-policy.json` text. Throws ConfigFileError listing every issue. */
export function parseGatePolicyFile(text: string): GatePolicyOverrides {
  return parseConfigText(text, gatePolicyOverridesSchema, "gate-policy.json");
}

// ---------------------------------------------------------------------------
// The deterministic override
// ---------------------------------------------------------------------------

export const NO_TRACK = "none";

export interface GateInput {
  /** The enabled track id the model chose, or "none". */
  track: string;
  gates: GateBlock;
  /** Dealbreaker ids the model found applicable. Unknown ids are ignored. */
  dealbreakersHit: string[];
  modelScore: number;
  /** Flags the deterministic pipeline attached (filter, location, scans). */
  pipelineFlags: string[];
  /** The model's own output flags. */
  modelFlags?: string[];
  companyScale: "startup" | "midsize" | "large" | "unknown";
  /**
   * Whether the apply URL is the employer's own board or ATS rather than an
   * aggregator. Decided in code from the URL host, never asked of the model.
   */
  employerBoardUrl: boolean;
  /** Pay the source states in structured form, preferred over the model's reading. */
  postedPay?: { min?: number | null; max?: number | null; period?: string | null; currency?: string | null } | null;
  /**
   * The workplace type the source or the location rules recorded for the
   * posting (structured board fields win over a model's "unclear").
   */
  workplaceType?: "remote" | "hybrid" | "onsite" | "unknown";
}

/**
 * A posting whose source marks it on-site or hybrid, and whose text the model
 * could not read as remote, is treated as on-site or hybrid. "Unclear" is for a
 * posting that says nothing either way; a structured field that says on-site
 * is not silence. A body that states remote work makes the model answer
 * `remote_ok`, which this never overrides.
 */
export function reconcileRemoteGate(gates: GateBlock, workplaceType: GateInput["workplaceType"]): GateBlock {
  if (gates.remote === "unclear" && (workplaceType === "onsite" || workplaceType === "hybrid")) {
    return { ...gates, remote: "hybrid_or_onsite" };
  }
  return gates;
}

export interface PayVerdict {
  min: number;
  max: number;
  mid: number;
  source: "posted" | "model";
  floorUsd: number | null;
  belowFloor: boolean;
}

export interface DealbreakerHit {
  id: string;
  description: string;
  effect: "fail" | "cap";
  cap: number;
  source: "global" | "track";
}

export interface GateVerdict {
  score: number;
  /** Unmodified model score, kept so calibration drift stays measurable. */
  modelScore: number;
  /** The chosen track id ("none" when the posting fits no enabled track). */
  track: string;
  /** The chosen track's display name, null for "none". */
  trackName: string | null;
  /** Every ceiling that fired, tightest first. */
  caps: Array<{ cap: number; reason: string }>;
  /** Every adjustment that fired (applied before the ceiling). */
  adjustments: Array<{ delta: number; reason: string }>;
  dealbreakers: DealbreakerHit[];
  /** One-line summary appended to the rationale. */
  summary: string;
  /** Flags this module derives, added to the persisted flag set. */
  derivedFlags: string[];
  /** True when the ceiling is at or below `hardFailScore`. */
  gateFailed: boolean;
  /** True when the posting is not backed by an employer board URL. */
  unverifiedLive: boolean;
  /** Never route this posting instant (a failed gate or an unverified posting). */
  forbidInstant: boolean;
  pay: PayVerdict | null;
  /** The chosen track's routing thresholds, applied over the global ones. */
  routing: TrackRouting;
}

type Cap = { cap: number; reason: string };

const label = (value: string): string => value.replace(/_/g, " ");

function flagValue(flags: readonly string[], prefix: string): string | null {
  const hit = flags.find((f) => f.startsWith(`${prefix}:`));
  return hit ? hit.slice(prefix.length + 1) : null;
}

function readPay(input: GateInput, policy: GatePolicy): PayVerdict | null {
  const posted = annualizePay(input.postedPay ?? {});
  const read =
    posted ?? annualizePay({ min: input.gates.payMin, max: input.gates.payMax, period: input.gates.payPeriod });
  if (!read) return null;
  const floorUsd = policy.payFloor.annualUsd;
  return {
    ...read,
    source: posted ? "posted" : "model",
    floorUsd,
    belowFloor: floorUsd !== null && read.max < floorUsd,
  };
}

function gateCaps(input: GateInput, policy: GatePolicy): Cap[] {
  const g = input.gates;
  const caps: Cap[] = [];
  const keyed = <K extends string>(map: Partial<Record<K, number>>, key: K, reason: string) => {
    const cap = map[key];
    if (cap !== undefined) caps.push({ cap, reason });
  };
  keyed(policy.remoteCaps, g.remote, `remote: ${label(g.remote)}`);
  keyed(policy.orgTypeCaps, g.orgType, `org type: ${label(g.orgType)}`);
  keyed(policy.leadershipCaps, g.leadership, `leadership: ${label(g.leadership)}`);
  keyed(policy.travelCaps, g.travel, `travel: ${label(g.travel)}`);
  for (const finding of CAPPABLE_FINDINGS) {
    if (g[finding]) keyed(policy.findingCaps, finding, FINDING_REASONS[finding]);
  }
  for (const [prefix, cap] of Object.entries(policy.titleFlagCaps)) {
    const term = flagValue(input.pipelineFlags, prefix);
    if (term) caps.push({ cap, reason: `${label(prefix)} (${term})` });
  }
  return caps;
}

function resolveDealbreakers(input: GateInput, policy: GatePolicy, track: Track | null): DealbreakerHit[] {
  const hit = new Set(input.dealbreakersHit);
  const candidates: Array<{ d: Dealbreaker; source: "global" | "track" }> = [
    ...policy.dealbreakers.map((d) => ({ d, source: "global" as const })),
    ...(track?.dealbreakers ?? []).map((d) => ({ d, source: "track" as const })),
  ];
  const seen = new Set<string>();
  const out: DealbreakerHit[] = [];
  for (const { d, source } of candidates) {
    if (!hit.has(d.id) || seen.has(d.id)) continue;
    seen.add(d.id);
    out.push({
      id: d.id,
      description: d.description,
      effect: d.effect,
      cap: d.effect === "fail" ? policy.hardFailScore : (d.cap ?? policy.hardFailScore),
      source,
    });
  }
  return out;
}

/**
 * Ownership and company health. The two past-tense events (a workforce cut, a
 * sale process) share the smaller `healthEventsFloor` budget; everything is
 * then floored again as a whole by `healthDeltaFloor`. The item that exhausts
 * a budget is applied partially and says so.
 */
function healthAdjustments(gates: GateBlock, policy: GatePolicy): Array<{ delta: number; reason: string }> {
  const spend = (items: Array<{ delta: number; reason: string }>, floor: number) => {
    const out: Array<{ delta: number; reason: string }> = [];
    let budget = floor; // negative, counts up toward zero
    for (const item of items) {
      if (budget === 0) break;
      const applied = Math.max(item.delta, budget);
      if (applied === 0) continue;
      out.push(applied === item.delta ? item : { delta: applied, reason: `${item.reason} (floored)` });
      budget -= applied;
    }
    return out;
  };

  const events: Array<{ delta: number; reason: string }> = [];
  if (gates.workforceCut) events.push({ delta: policy.workforceCutDelta, reason: `workforce cut: ${gates.workforceCut}` });
  if (gates.saleProcess) events.push({ delta: policy.saleProcessDelta, reason: `sale process: ${gates.saleProcess}` });

  const all: Array<{ delta: number; reason: string }> = [];
  if (gates.ownership === "pe_lean_cut") all.push({ delta: policy.peLeanCutDelta, reason: "cost-cutting PE owner" });
  all.push(...spend(events, policy.healthEventsFloor));
  return spend(all, policy.healthDeltaFloor);
}

/**
 * Apply the policy to one model output.
 *
 * Order: the effective policy is the global policy with the chosen track's
 * overrides merged in; every ceiling is collected (gates, title flags, pay
 * floor, unverified posting, no track, dealbreakers) and the tightest wins;
 * adjustments (health, the track's `scoreDelta`) move the model's fit score
 * before that ceiling applies, so a cap always means "at most". A failed gate
 * is terminal: no adjustment is stacked under it.
 */
export function applyGatePolicy(rawInput: GateInput, policy: GatePolicy, tracks: readonly Track[]): GateVerdict {
  const input = { ...rawInput, gates: reconcileRemoteGate(rawInput.gates, rawInput.workplaceType) };
  const enabled = tracks.filter((t) => t.enabled);
  const track = input.track === NO_TRACK ? null : (enabled.find((t) => t.id === input.track) ?? null);
  const effective = track ? mergeGatePolicy(policy, track.policy) : policy;
  const fail = effective.hardFailScore;

  const caps = gateCaps(input, effective);

  const pay = readPay(input, effective);
  if (pay?.belowFloor && pay.floorUsd !== null)
    caps.push({
      cap: effective.payFloor.belowFloorCap,
      reason: `pay tops out at $${Math.round(pay.max / 1000)}k, under the $${Math.round(pay.floorUsd / 1000)}k floor`,
    });

  const unverifiedLive = !input.employerBoardUrl;
  if (unverifiedLive && effective.unverifiedLiveCap !== null)
    caps.push({ cap: effective.unverifiedLiveCap, reason: "no employer board URL" });

  if (!track)
    caps.push({
      cap: effective.noTrackCap ?? fail,
      reason: input.track === NO_TRACK ? "fits no track" : `unknown or disabled track "${input.track}"`,
    });

  const dealbreakers = resolveDealbreakers(input, effective, track);
  for (const d of dealbreakers)
    caps.push({ cap: d.cap, reason: `dealbreaker: ${d.id}${d.effect === "fail" ? "" : " (capped)"}` });

  caps.sort((a, b) => a.cap - b.cap);
  const ceiling = caps.length > 0 ? caps[0].cap : 10;
  const gateFailed = ceiling <= fail;

  const adjustments: Array<{ delta: number; reason: string }> = [];
  if (!gateFailed) {
    adjustments.push(...healthAdjustments(input.gates, effective));
    if (track && track.scoreDelta !== 0)
      adjustments.push({ delta: track.scoreDelta, reason: `track ${track.name}` });
  }

  const adjusted = input.modelScore + adjustments.reduce((sum, a) => sum + a.delta, 0);
  const score = Math.max(1, Math.min(10, adjusted, ceiling));

  const verdictBase = {
    track: track?.id ?? NO_TRACK,
    trackName: track?.name ?? null,
    pay,
  };
  return {
    score,
    modelScore: input.modelScore,
    ...verdictBase,
    caps,
    adjustments,
    dealbreakers,
    summary: withNoBodyNote(buildGateSummary(input.gates, verdictBase), input.pipelineFlags),
    derivedFlags: derivedFlags(input, track, enabled.length, unverifiedLive, pay, dealbreakers),
    gateFailed,
    unverifiedLive,
    forbidInstant: gateFailed || unverifiedLive,
    routing: track?.routing ?? {},
  };
}

function derivedFlags(
  input: GateInput,
  track: Track | null,
  enabledCount: number,
  unverifiedLive: boolean,
  pay: PayVerdict | null,
  dealbreakers: DealbreakerHit[],
): string[] {
  const g = input.gates;
  const flags: string[] = [`track:${track?.id ?? NO_TRACK}`];
  // The badge label is only worth showing when there is more than one track.
  if (track && enabledCount > 1) flags.push(`track_label:${track.name}`);
  if (!track) flags.push("no-track");
  if (unverifiedLive) flags.push("unverified-live");
  if (g.remote !== "remote_ok") flags.push(`remote-${g.remote.replace(/_/g, "-")}`);
  if (g.travel === "occasional" || g.travel === "regular") flags.push(`travel-${g.travel}`);
  if (g.contractOrTemp) flags.push("contract-or-temp");
  if (g.extremeHoursSignal) flags.push("extreme-hours");
  if (g.ownership === "pe_lean_cut") flags.push("pe-lean-cut");
  if (g.workforceCut) flags.push("workforce-cut");
  if (g.saleProcess) flags.push("sale-process");
  if (pay?.belowFloor) flags.push("below-pay-floor");
  for (const d of dealbreakers) flags.push(`dealbreaker:${d.id}`);
  return flags;
}

/** A posting judged on its title alone says so first. */
export function withNoBodyNote(summary: string, pipelineFlags: readonly string[]): string {
  return pipelineFlags.includes("no_body") ? `No body: scored on the title · ${summary}` : summary;
}

/**
 * The gate summary appended to the rationale. Generated from the typed fields
 * rather than asked of the model, so it can never drift from the score.
 */
export function buildGateSummary(
  g: GateBlock,
  context: { trackName: string | null; pay: PayVerdict | null },
): string {
  const health = [g.workforceCut, g.saleProcess].filter(Boolean).join("; ");
  const parts = [
    `Gates: remote [${label(g.remote)}]`,
    `org [${label(g.orgType)}]`,
    `leadership [${label(g.leadership)}]`,
    `ownership [${label(g.ownership)}]`,
    `health [${health ? `flag: ${health}` : "clean"}]`,
    `travel [${label(g.travel)}]`,
    g.contractOrTemp ? "contract or temp" : null,
    g.hoursPerWeek !== null ? `${g.hoursPerWeek}h/wk` : null,
    g.extremeHoursSignal ? "extreme-hours signal" : null,
    context.pay ? `pay [${formatAnnualPay(context.pay)}${context.pay.belowFloor ? ", under floor" : ""}]` : null,
    `track [${context.trackName ?? "none"}]`,
  ];
  return parts.filter(Boolean).join(" · ");
}

/**
 * The one-line explanation of what the deterministic layer did to the model's
 * number. Empty when it did nothing, so a clean posting reads clean.
 */
export function buildVerdictNote(verdict: Pick<GateVerdict, "caps" | "adjustments" | "modelScore">): string {
  const parts: string[] = [];
  const adjusted = verdict.modelScore + verdict.adjustments.reduce((sum, a) => sum + a.delta, 0);
  if (verdict.caps.length > 0 && verdict.caps[0].cap < adjusted) {
    parts.push(`Capped at ${verdict.caps[0].cap} (${verdict.caps[0].reason})`);
  }
  for (const adjustment of verdict.adjustments) {
    parts.push(`${adjustment.delta > 0 ? `+${adjustment.delta}` : adjustment.delta} for ${adjustment.reason}`);
  }
  if (parts.length === 0) return "";
  return `${parts.join("; ")}. Model said ${verdict.modelScore}.`;
}

/**
 * The compact gate readings a digest line carries, read from the stored
 * verdict. Only non-default readings are shown. Null when the row has no
 * gate block (unscored, or scored before the gate layer).
 */
const REMOTE_DIGEST_LABELS: Record<GateBlock["remote"], string> = {
  remote_ok: "remote",
  residency_restricted: "remote, residency restricted",
  hybrid_or_onsite: "hybrid or on-site",
  outside_region: "outside region",
  unclear: "remote unclear",
};

export function buildDigestGateLine(verdict: unknown): string | null {
  const v = verdict as {
    gates?: Partial<GateBlock>;
    pay?: Partial<PayVerdict> | null;
    dealbreakers?: Array<{ id?: string }> | null;
    noBody?: boolean;
    doubleRead?: {
      first?: { score?: number | null; track?: string | null } | null;
      second?: { score?: number | null; track?: string | null } | null;
      trackSplit?: unknown;
    } | null;
  } | null;
  const g = v?.gates;
  if (!g) return null;
  const dr = v?.doubleRead;
  const p = v?.pay;
  const pay =
    p?.min != null && p?.max != null && p?.mid != null
      ? `${formatAnnualPay({ min: p.min, max: p.max, mid: p.mid })}${p.belowFloor ? " (under floor)" : ""}`
      : null;
  return [
    v?.noBody ? "no body (title only)" : null,
    dr?.trackSplit && dr.first && dr.second
      ? `split: ${dr.first.track ?? "?"} ${dr.first.score ?? "?"} / ${dr.second.track ?? "?"} ${dr.second.score ?? "?"}`
      : null,
    pay,
    g.remote ? REMOTE_DIGEST_LABELS[g.remote] : null,
    g.travel && g.travel !== "none" ? `travel ${g.travel}` : null,
    g.orgType ? label(g.orgType) : null,
    g.leadership && g.leadership !== "ic" ? label(g.leadership) : null,
    g.contractOrTemp ? "contract or temp" : null,
    g.hoursPerWeek != null ? `${g.hoursPerWeek}h/wk` : null,
    g.extremeHoursSignal ? "extreme-hours signal" : null,
    g.ownership && g.ownership !== "independent" && g.ownership !== "public" ? `owner ${label(g.ownership)}` : null,
    g.workforceCut ? "workforce cut" : null,
    g.saleProcess ? "sale process" : null,
    ...(v?.dealbreakers ?? []).map((d) => (d.id ? `dealbreaker ${d.id}` : null)),
  ]
    .filter(Boolean)
    .join(" · ");
}

/** A double read, as one line for the job page. Null when there was none. */
export function buildDoubleReadReadout(verdict: unknown): string | null {
  const read = (verdict as { doubleRead?: Record<string, unknown> | null } | null)?.doubleRead;
  if (!read) return null;
  const first = read.first as { track?: string; score?: number } | null;
  const second = read.second as { track?: string; score?: number } | null;
  if (!second) return `double read: second reading unavailable (${String(read.unavailable ?? "unknown")})`;
  const split = read.trackSplit ? " · tracks disagreed, routed on the lower score and never instant" : "";
  return `double read: first ${first?.track ?? "?"} ${first?.score ?? "?"}, second ${second.track ?? "?"} ${second.score ?? "?"}, used ${String(read.used)}${split}`;
}
