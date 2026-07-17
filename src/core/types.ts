import { z } from "zod";
import { EMPLOYMENT_TYPES, LOCATION_ELIGIBILITIES, WORKPLACE_TYPES } from "@/db/schema";

/**
 * Canonical contracts (DESIGN.md §4.1, §7, §8).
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
  descriptionHtml: z.string(),
  applyUrl: z.url(),
  postedAt: z.iso.datetime({ offset: true }).optional(), // many sources omit; firstSeenAt is the reliable clock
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

export const filterPolicySchema = z.object({
  title: z.object({
    include: z.array(z.string().min(1)),
    hardExclude: z.array(z.string().min(1)),
    softExclude: z.array(z.string().min(1)),
    // Regex-source strings for titles eligible for deterministic escalation.
    // The property default keeps older stored policy rows backward-compatible.
    corePatterns: z.array(regexSourceSchema).default(["product\\s+manager"]),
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
  }),
  employmentTypes: z.array(employmentTypeSchema).min(1),
  routing: z.object({
    instantMin: z.number().int().min(1).max(10),
    digestMin: z.number().int().min(1).max(10),
    exceptionalOnlyMin: z.number().int().min(1).max(10),
  }),
});

export type FilterPolicy = z.infer<typeof filterPolicySchema>;

/** Shipping default — a documented starter policy (§7). */
export const DEFAULT_FILTER_POLICY: FilterPolicy = {
  title: {
    // Recall-first title gate. The title check
    // is only the coarse "is this a product role at all?" net — ANY title with
    // "product" passes (plus the PM shorthands "apm"/"pm,"), and the enrichment
    // + candidate profile do the nuanced seniority/stage judgment. We deliberately
    // accept product-adjacent noise (designer/marketing/counsel) at this bar; the
    // scoring prompt is calibrated to rank those down.
    include: ["product", "apm", "pm,"],
    // No hard title exclusions: a blunt pre-filter was silently killing the
    // founding / early-stage leadership tier. Leadership titles pass and are
    // scored using the configured profile and directives.
    hardExclude: [],
    // Seniority/leadership terms flag `senior_title` so enrichment applies the
    // configured calibration rather than dropping potentially relevant roles.
    softExclude: [
      "senior",
      "sr.",
      "lead",
      "principal",
      "staff",
      "group product",
      "head of",
      "director",
      "vp",
      "vice president",
      "chief",
    ],
    corePatterns: ["product\\s+manager"],
  },
  location: {
    remoteUs: "eligible",
    // Illustrative vocabulary: the three entries document eligible,
    // soft-preference, and exceptional-only matches; unlisted states use `otherUs`.
    hybridOrOnsiteStates: {
      CA: "eligible",
      NY: "soft",
      MA: "exceptional_only",
    },
    otherUs: "ineligible",
    nonUs: "ineligible",
  },
  employmentTypes: ["full_time"],
  // Example thresholds: 6+ alerts immediately; 4-5 waits for the digest; an
  // exceptional-only location must reach 9 for an immediate alert.
  routing: { instantMin: 6, digestMin: 4, exceptionalOnlyMin: 9 },
};

// ---------------------------------------------------------------------------
// Seniority policy (DB-backed; defaults preserve the original routing/fetch)
// ---------------------------------------------------------------------------

export const seniorityPolicySchema = z.object({
  escalateAccessibleRoles: z.boolean(),
  accessiblePmMaxYears: z.number().int().min(1).max(50),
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
  escalateAccessibleRoles: true,
  accessiblePmMaxYears: 5,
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

/** Shipping default: 48h hard ceiling and 24h instant ceiling. */
export const DEFAULT_FRESHNESS_POLICY: FreshnessPolicy = {
  maxIngestAgeHours: 48,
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
  // The steering agent + the Letter Workspace chat both consume the `agent`
  // kind (V5 §4.2). Weekly pool like the others. `.default()` keeps older
  // stored rows (and the two-field save form) valid — they inherit this floor
  // rather than failing validation.
  agentWeekly: z.number().int().positive().default(300),
});

export type LlmCaps = z.infer<typeof llmCapsSchema>;

export const DEFAULT_LLM_CAPS: LlmCaps = {
  classifierWeekly: 400,
  enrichmentWeekly: 350,
  agentWeekly: 300,
};

// ---------------------------------------------------------------------------
// Enrichment output contract (§8)
// ---------------------------------------------------------------------------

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
  agent: "claude-sonnet-5",
  enrichment: "claude-sonnet-5",
  classifier: "claude-sonnet-5",
};

// ---------------------------------------------------------------------------
// Candidate profile (DB-backed; seeded from /operator/operator-profile.md)
// ---------------------------------------------------------------------------

export const operatorProfileSchema = z.object({
  markdown: z.string().min(1),
  updatedAt: z.iso.datetime({ offset: true }).optional(),
});

export type OperatorProfile = z.infer<typeof operatorProfileSchema>;

/**
 * The hiring company's scale, extracted by enrichment from the posting text,
 * the company block, and general knowledge of well-known companies. "startup"
 * = genuinely small / seed-stage, or clearly the first/only product seat;
 * "large" =
 * big tech / public / enterprise / household-name established; "unknown" when
 * genuinely unsure. Scopes the accessible-PM escalation boost for senior
 * titles (routing.ts computeEscalation).
 */
export const companyScaleSchema = z.enum(["startup", "midsize", "large", "unknown"]);
export type CompanyScale = z.infer<typeof companyScaleSchema>;

export const enrichmentOutputSchema = z.object({
  score: z.number().int().min(1).max(10),
  rationale: z.string().min(1), // ≤60 words by prompt contract; not enforced here
  flags: z.array(z.string()),
  /**
   * The LOWER bound (in years) of any formal PM-experience requirement stated in
   * the posting; null when none is stated. A factual extraction the deterministic
   * router may use to escalate accessible product-manager roles.
   */
  minPmYearsRequired: z.number().int().min(0).nullable(),
  companyScale: companyScaleSchema,
});

export type EnrichmentOutput = z.infer<typeof enrichmentOutputSchema>;
