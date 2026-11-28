import { z } from "zod";
import { EMPLOYMENT_TYPES, LOCATION_ELIGIBILITIES, WORKPLACE_TYPES } from "@/db/schema";
import { gateBlockSchema, type Dealbreaker } from "./scoring-gates";
import { dealbreakerIds, enabledTrackIds, type Track } from "./tracks";
import { isRemoteRocketshipPage, REMOTEROCKETSHIP_PAGE_RULE } from "@/adapters/remoterocketship-pages";

/**
 * Canonical contracts (docs/history/DESIGN.md §4.1, §7, §8).
 *
 * These are Zod schemas, not just types: adapters and the pipeline must
 * `parse` through them at the boundary, never cast.
 */

export const workplaceTypeSchema = z.enum(WORKPLACE_TYPES);
export type WorkplaceType = z.infer<typeof workplaceTypeSchema>;

export const employmentTypeSchema = z.enum(EMPLOYMENT_TYPES);
export type EmploymentType = z.infer<typeof employmentTypeSchema>;

export const locationEligibilitySchema = z.enum(LOCATION_ELIGIBILITIES);
export type LocationEligibility = z.infer<typeof locationEligibilitySchema>;

// ---------------------------------------------------------------------------
// CanonicalJobPosting (§4.1)
// ---------------------------------------------------------------------------

export const canonicalJobPostingSchema = z.object({
  fingerprint: z.string().min(1),
  source: z.string().min(1), // adapter id, e.g. "greenhouse"
  companyRef: z.string().min(1), // companies.id
  title: z.string().min(1),
  locations: z.array(z.string()), // raw location strings as the source provides them
  workplaceType: workplaceTypeSchema,
  employmentType: employmentTypeSchema,
  compMin: z.number().int().nonnegative().optional(),
  compMax: z.number().int().nonnegative().optional(),
  compCurrency: z.string().optional(),
  /** hour | day | week | month | year, when the source states it. */
  compPeriod: z.enum(["hour", "day", "week", "month", "year"]).optional(),
  descriptionHtml: z.string(),
  applyUrl: z.url(),
  postedAt: z.iso.datetime({ offset: true }).optional(), // many sources omit; firstSeenAt is the reliable clock
  /**
   * How precise `postedAt` is. "day" means the source gave a bare calendar date
   * and the time was invented; measured as exact, a TheirStack posting
   * captured on the following UTC day would read as many hours old and lose
   * its instant alert. Omitted means an exact timestamp.
   */
  postedAtPrecision: z.enum(["day", "exact", "unknown"]).optional(),
  raw: z.unknown(), // original source payload, stored verbatim
});

export type CanonicalJobPosting = z.infer<typeof canonicalJobPostingSchema>;

/**
 * What an adapter's `normalize` emits (§5): everything except the
 * fingerprint, which core computes (§4.2) so the dedup rule lives in exactly
 * one place.
 */
export const canonicalJobPostingDraftSchema = canonicalJobPostingSchema.omit({
  fingerprint: true,
});

export type CanonicalJobPostingDraft = z.infer<typeof canonicalJobPostingDraftSchema>;

// ---------------------------------------------------------------------------
// FilterPolicy (§7)
// ---------------------------------------------------------------------------

/** Eligibility levels assignable to a state in the policy (no "unknown"). */
export const policyEligibilitySchema = z.enum([
  "eligible",
  "soft",
  "exceptional_only",
  "ineligible",
]);
export type PolicyEligibility = z.infer<typeof policyEligibilitySchema>;

const regexSourceSchema = z
  .string()
  .min(1)
  .refine((source) => {
    try {
      new RegExp(source, "i");
      return true;
    } catch {
      return false;
    }
  }, "must be a valid regular-expression source");

/** Server-side sourcing knobs. Every field is optional in stored rows. */
export const sourcingPolicySchema = z.object({
  /**
   * Skip director, head-of, VP and chief titles at the source, so paid feeds
   * never buy them. Off by default: the policy has to ask for it.
   */
  excludeLeadership: z.boolean().default(false),
  /** Skip intern and internship titles at the source. Off by default. */
  excludeInternships: z.boolean().default(false),
  /**
   * Only buy postings that state annualised pay at or above this (TheirStack
   * `min_salary_usd`). A posting that states no pay is not returned, so leave
   * it unset unless missing pay is acceptable to lose.
   */
  minSalaryUsd: z.number().int().positive().optional(),
  /**
   * Industry ids never bought (TheirStack `industry_id_not`, LinkedIn
   * industry codes). Empty by default. Note the provider also drops
   * employers with no industry on record once this is set.
   */
  industryDenyIds: z.array(z.number().int().positive()).default([]),
  /**
   * Remote Rocketship category pages to read, as paths on remoterocketship.com
   * ("/jobs/<category>/", optionally with its filter query string) or full
   * URLs there. Empty by default, which keeps that source idle.
   */
  remoteRocketshipPages: z
    .array(z.string().refine(isRemoteRocketshipPage, `must be ${REMOTEROCKETSHIP_PAGE_RULE}`))
    .default([]),
});

export type SourcingPolicy = z.infer<typeof sourcingPolicySchema>;

export const DEFAULT_SOURCING_POLICY: SourcingPolicy = {
  excludeLeadership: false,
  excludeInternships: false,
  industryDenyIds: [],
  remoteRocketshipPages: [],
};

export const filterPolicySchema = z.object({
  title: z.object({
    /**
     * The title net: terms matched case-insensitively against the whole
     * title (word-bounded for plain words, substring for terms with
     * punctuation). A posting matching none of them is stored as
     * `title_mismatch` and never reaches a model.
     *
     * An EMPTY list admits nothing: until the user configures targeting, no
     * posting passes the title gate, no paid feed is queried, and boards are
     * read only so closed-job detection stays correct. This is deliberate:
     * an unconfigured install must not spend model calls or credits on every
     * title it sees.
     */
    include: z.array(z.string().min(1)),
    hardExclude: z.array(z.string().min(1)),
    /**
     * Regex-source hard exclusions, for title shapes a substring cannot
     * express (people-manager titles such as "Manager II, Analytics" without
     * catching the many IC titles that carry the word "manager").
     */
    hardExcludePatterns: z.array(regexSourceSchema).default([]),
    /**
     * Hard exclusions matched against the WHOLE title, qualifiers included.
     * Everything else excludes on the role head, because a qualifier usually
     * names an angle rather than the position. A clearance requirement is the
     * opposite case: "Data Scientist (Active TS/SCI Required)" is
     * disqualifying precisely because of its parenthetical.
     */
    hardExcludeFullTitle: z.array(z.string().min(1)).default([]),
    /**
     * Title terms that FLAG rather than exclude, keyed by the flag they emit
     * (`<flag>:<term>`). The gate policy decides what each flag costs, so a
     * posting is still scored and visible rather than silently dropped.
     */
    flagTerms: z.record(z.string().min(1), z.array(z.string().min(1))).default({}),
    /**
     * Title terms admitted ONLY when the posting shows contingent-work
     * evidence: part-time, contract, fractional, freelance or temporary in
     * the title, a part-time or contract employment type, a stated weekly
     * figure under 35 hours, or "part-time", "fractional" or "retainer" in the
     * body. For a term that is too
     * broad as a full-time net but wanted as part-time or contract work.
     */
    contingentInclude: z.array(z.string().min(1)).default([]),
    /**
     * Trial terms: include terms being evaluated. Each must also be in
     * `include`; a posting admitted by one of them ALONE carries the flag
     * `wide_net_title:<term>`, which the weekly trial report counts (what the
     * terms admitted, what they cost, how they scored), so a broadened net
     * can be kept or trimmed on evidence.
     */
    wideNetTerms: z.array(z.string().min(1)).default([]),
    /**
     * Terms whose role is never wanted. Matched on the role head and excluded
     * before any model call, unless a `coreTerms` entry also matches.
     */
    neverTerms: z.array(z.string().min(1)).default([]),
    /**
     * The core titles. A posting admitted by the include net that matches
     * none of these is in the strict tier (flag `tier:strict`): scored like any
     * other, and held to `routing.strictDigestMin` before it reaches Slack.
     * Empty means no tiers.
     */
    coreTerms: z.array(z.string().min(1)).default([]),
    /**
     * Terms that keep a title in the strict tier even when a core term also
     * matches (for example "manager" when the core term is "data scientist"
     * and people-manager seats need a higher bar).
     */
    strictTerms: z.array(z.string().min(1)).default([]),
    /** Seniority terms that flag `senior_title` for scoring rather than exclude. */
    softExclude: z.array(z.string().min(1)),
    /**
     * Optional regex-source title patterns (case-insensitive) describing the
     * wanted titles more precisely than the include terms. When set, paid
     * feeds that match patterns (TheirStack) are queried with these instead
     * of patterns derived from `include`. Empty by default.
     */
    corePatterns: z.array(regexSourceSchema).default([]),
  }),
  location: z.object({
    remoteUs: policyEligibilitySchema,
    // Keyed by two-letter state code, e.g. { "TX": "eligible", "NY": "exceptional_only" }
    hybridOrOnsiteStates: z.record(
      z.string().regex(/^[A-Z]{2}$/, "state keys are two-letter codes"),
      policyEligibilitySchema,
    ),
    otherUs: policyEligibilitySchema,
    nonUs: policyEligibilitySchema,
    /**
     * Opt-in: at a watchlist company (one the user chose), treat an on-site or
     * hybrid US role in an unlisted state as `soft` instead of `ineligible`, so
     * it still reaches the scorer. Only has an effect when `otherUs` is
     * `ineligible`; `nonUs` and the per-state settings are unchanged. Off by
     * default: for a remote-only search it would spend a model call on every
     * on-site US role at every watchlist company.
     */
    watchlistRelaxOtherUs: z.boolean().default(false),
    /**
     * ISO-3166 alpha-2 countries paid feeds are queried for. Defaults to the
     * US, which the eligibility fields above describe.
     */
    countryCodes: z.array(z.string().regex(/^[A-Z]{2}$/, "country codes are two-letter codes")).min(1).default(["US"]),
  }),
  employmentTypes: z.array(employmentTypeSchema).min(1),
  routing: z.object({
    instantMin: z.number().int().min(1).max(10),
    digestMin: z.number().int().min(1).max(10),
    exceptionalOnlyMin: z.number().int().min(1).max(10),
    /**
     * The digest floor for strict-tier titles (see `coreTerms`). Absent means
     * the ordinary `digestMin`.
     */
    strictDigestMin: z.number().int().min(1).max(10).optional(),
  }),
  /** What paid and board feeds are asked for, derived into feed queries by core/targeting.ts. */
  sourcing: sourcingPolicySchema.default(DEFAULT_SOURCING_POLICY),
});

export type FilterPolicy = z.infer<typeof filterPolicySchema>;

/**
 * Shipping default: a NEUTRAL starter policy. It names no titles, so nothing
 * passes the title gate until the user configures targeting (see
 * operator/examples/targeting.json and `title.include` above). Location is
 * remote within the US; routing sends 7+ immediately and 4-6 to the digest.
 */
export const DEFAULT_FILTER_POLICY: FilterPolicy = {
  title: {
    include: [],
    hardExclude: [],
    hardExcludePatterns: [],
    hardExcludeFullTitle: [],
    flagTerms: {},
    contingentInclude: [],
    wideNetTerms: [],
    neverTerms: [],
    coreTerms: [],
    strictTerms: [],
    softExclude: [],
    corePatterns: [],
  },
  location: {
    remoteUs: "eligible",
    hybridOrOnsiteStates: {},
    otherUs: "ineligible",
    nonUs: "ineligible",
    watchlistRelaxOtherUs: false,
    countryCodes: ["US"],
  },
  employmentTypes: ["full_time"],
  routing: { instantMin: 7, digestMin: 4, exceptionalOnlyMin: 9 },
  sourcing: DEFAULT_SOURCING_POLICY,
};

// ---------------------------------------------------------------------------
// Seniority policy (DB-backed; defaults preserve the original routing/fetch)
// ---------------------------------------------------------------------------

export const seniorityPolicySchema = z.object({
  smallCompanyCarveOut: z.boolean(),
  smallCompanyMaxEmployees: z
    .number()
    .int()
    .min(1)
    .max(1_000_000)
    .describe(
      "Maximum employee count for the small-company carve-out; keep it consistent with the enrichment prompt's startup definition if changed.",
    ),
});

export type SeniorityPolicy = z.infer<typeof seniorityPolicySchema>;

export const DEFAULT_SENIORITY_POLICY: SeniorityPolicy = {
  smallCompanyCarveOut: true,
  smallCompanyMaxEmployees: 20,
};

// ---------------------------------------------------------------------------
// Freshness policy (DESIGN-V2 §5.6 — the system's reason to exist is NEW
// postings; old ones must never spend a model call or fire an alert)
// ---------------------------------------------------------------------------

/**
 * Two age thresholds, editable in Settings:
 *   - maxIngestAgeHours: hard ceiling. A posting older than this is marked
 *     `stale` BEFORE the classifier or enrichment runs — no model call, no
 *     notification. Protects the finite caps and keeps stale jobs out of the
 *     funnel entirely.
 *   - instantMaxAgeHours: a posting older than this (but within the ingest
 *     ceiling) is still scored, but can only ever route to digest, never an
 *     instant "drop everything" ping. The target freshness envelope.
 *
 * "Age" is measured from the posting's effective timestamp: `postedAt` when
 * the source provides it, else `firstSeenAt` — except on a company's first
 * (baseline) poll, where `firstSeenAt` is meaningless (everything is seen
 * "now") so a missing `postedAt` reads as unknown age → stale.
 */
export const freshnessPolicySchema = z
  .object({
    maxIngestAgeHours: z
      .number()
      .int()
      .min(1)
      .max(24 * 90),
    instantMaxAgeHours: z
      .number()
      .int()
      .min(1)
      .max(24 * 90),
  })
  .refine((p) => p.instantMaxAgeHours <= p.maxIngestAgeHours, {
    message: "instantMaxAgeHours must be ≤ maxIngestAgeHours",
    path: ["instantMaxAgeHours"],
  });

export type FreshnessPolicy = z.infer<typeof freshnessPolicySchema>;

/**
 * Shipping default: 72h hard ceiling and 24h instant ceiling. 72 hours lets a
 * posting published on Friday evening survive until Monday's first in-window
 * poll when the schedule skips weekends.
 */
export const DEFAULT_FRESHNESS_POLICY: FreshnessPolicy = {
  maxIngestAgeHours: 72,
  instantMaxAgeHours: 24,
};

// ---------------------------------------------------------------------------
// LLM caps (§2.5 — enforced ceilings, stored in settings)
// ---------------------------------------------------------------------------

// Caps are enforced over a WEEKLY pool (UTC ISO week, Monday start) rather than
// daily, so weekend savings carry into the workweek and a busy weekday is not
// starved when polling is limited to business hours. Spend is still the
// only control; backfill absorbs any within-week overflow.
export const llmCapsSchema = z.object({
  classifierWeekly: z.number().int().positive(),
  enrichmentWeekly: z.number().int().positive(),
  // The steering agent consumes the `agent` kind (V5 §4.2). Weekly pool like
  // the others. `.default()` keeps older stored rows (and the two-field save
  // form) valid — they inherit this floor rather than failing validation.
  agentWeekly: z.number().int().positive().default(300),
});

export type LlmCaps = z.infer<typeof llmCapsSchema>;

export const DEFAULT_LLM_CAPS: LlmCaps = {
  classifierWeekly: 400,
  enrichmentWeekly: 350,
  agentWeekly: 300,
};

// ---------------------------------------------------------------------------
// LLM model selection (settings-configurable per PR-4)
// ---------------------------------------------------------------------------

export const llmModelsSchema = z.object({
  /** Steering chat agent (/api/steer workflow loop). */
  agent: z.string().min(1),
  enrichment: z.string().min(1),
  classifier: z.string().min(1),
});

export type LlmModels = z.infer<typeof llmModelsSchema>;

/**
 * Defaults live in src/llm/model-config.ts (env-overridable via
 * LLM_*_MODEL / LLM_*_EFFORT); this constant mirrors them for seeds/tests.
 */
export const DEFAULT_LLM_MODELS: LlmModels = {
  agent: "claude-sonnet-5-5",
  enrichment: "claude-cli:sonnet",
  classifier: "claude-cli:haiku",
};

// ---------------------------------------------------------------------------
// Candidate profile (DB-backed; pushed from operator/local/operator-profile.md)
// ---------------------------------------------------------------------------

export const operatorProfileSchema = z.object({
  markdown: z.string().min(1),
  updatedAt: z.iso.datetime({ offset: true }).optional(),
});

export type OperatorProfile = z.infer<typeof operatorProfileSchema>;

// ---------------------------------------------------------------------------
// Enrichment output contract
// ---------------------------------------------------------------------------

/**
 * The hiring company's scale, read from the posting, the company block and
 * general knowledge of well-known companies. "startup" = genuinely small or
 * seed-stage; "large" = big tech, public, enterprise or household-name;
 * "unknown" when genuinely unsure. Persisted as a `company_scale_*` flag.
 */
export const companyScaleSchema = z.enum(["startup", "midsize", "large", "unknown"]);
export type CompanyScale = z.infer<typeof companyScaleSchema>;

/**
 * The enrichment output for a given set of tracks. Field order is
 * load-bearing: structured output is generated in declaration order, so the
 * model commits to the track, the company scale, every gate finding and the
 * dealbreakers BEFORE it emits a number, which core/scoring-gates.ts then
 * passes through a deterministic ceiling.
 *
 * `track` is an enum of the enabled track ids plus "none"; `dealbreakersHit`
 * is an enum of the configured dealbreaker ids (a plain string list when none
 * are configured, which the policy then ignores).
 */
export function buildEnrichmentOutputSchema(tracks: readonly Track[], globalDealbreakers: readonly Dealbreaker[] = []) {
  const choices = [...enabledTrackIds(tracks), "none"];
  const dealbreakers = dealbreakerIds(tracks, globalDealbreakers);
  return z.object({
    track: z.enum(choices as [string, ...string[]]),
    companyScale: companyScaleSchema,
    gates: gateBlockSchema,
    dealbreakersHit:
      dealbreakers.length > 0
        ? z.array(z.enum(dealbreakers as [string, ...string[]]))
        : z.array(z.string()),
    score: z.number().int().min(1).max(10),
    rationale: z.string().min(1), // at most 60 words by prompt contract; not enforced here
    flags: z.array(z.string()),
  });
}

/**
 * The track-agnostic shape of an enrichment output, for code that stores or
 * reads outputs without knowing the configured tracks (fixtures, evals).
 */
export const enrichmentOutputSchema = z.object({
  track: z.string().min(1),
  companyScale: companyScaleSchema,
  gates: gateBlockSchema,
  dealbreakersHit: z.array(z.string()),
  score: z.number().int().min(1).max(10),
  rationale: z.string().min(1),
  flags: z.array(z.string()),
});

export type EnrichmentOutput = z.infer<typeof enrichmentOutputSchema>;
