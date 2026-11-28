import { z } from "zod";
import { PAY_PERIODS } from "@/core/pay";
import {
  LEADERSHIP_GATES,
  ORG_GATES,
  OWNERSHIP_GATES,
  REMOTE_GATES,
  TRAVEL_GATES,
} from "@/core/scoring-gates";

export const scoreBandSchema = z.enum(["1-3", "4-6", "7-10", "any"]);
export type ScoreBand = z.infer<typeof scoreBandSchema>;
export const concreteScoreBandSchema = z.enum(["1-3", "4-6", "7-10"]);
export type ConcreteScoreBand = z.infer<typeof concreteScoreBandSchema>;

/**
 * An expected band: one band, `any`, or a list of acceptable concrete bands
 * (for a score that a ceiling or adjustment can legitimately leave on either
 * side of a band boundary).
 */
export const bandExpectationSchema = z.union([
  scoreBandSchema,
  z.array(concreteScoreBandSchema).min(1),
]);
export type BandExpectation = z.infer<typeof bandExpectationSchema>;

export const companyScaleSchema = z.enum(["startup", "midsize", "large", "unknown"]);

export const PERSONA_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

const companyContextSchema = z
  .object({
    name: z.string().min(1),
    tier: z.string().min(1).default("B"),
    industryTags: z.array(z.string()).default([]),
    stage: z.string().nullable().default(null),
    notes: z.string().nullable().default(null),
  })
  .strict();

const capturedSourceSchema = z
  .object({
    kind: z.literal("captured"),
    fixture: z.string().startsWith("fixtures/"),
    adapter: z.enum(["ashby", "greenhouse", "lever", "theirstack"]),
    titlePattern: z.string().min(1),
    locationPattern: z.string().min(1).optional(),
  })
  .strict();

const syntheticSourceSchema = z
  .object({
    kind: z.literal("synthetic"),
    fixture: z.string().startsWith("evals/enrichment/cases/synthetic/"),
    titlePattern: z.string().min(1),
  })
  .strict();

export const enrichmentCaseSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    strata: z.array(z.string().min(1)).min(1),
    /**
     * The file personas this case is graded under. Each listed persona must
     * carry an expectation for it, and no persona may carry one for a case
     * that does not list it.
     */
    personas: z.array(z.string().regex(PERSONA_ID_PATTERN)).min(1).default(["example"]),
    source: z.discriminatedUnion("kind", [capturedSourceSchema, syntheticSourceSchema]),
    company: companyContextSchema.optional(),
    expectedExtractions: z
      .object({
        companyScale: companyScaleSchema,
      })
      .strict(),
    note: z.string().min(1).optional(),
  })
  .strict();

export type EnrichmentCase = z.infer<typeof enrichmentCaseSchema>;
export type CompanyContext = z.infer<typeof companyContextSchema>;

export const syntheticPostingFixtureSchema = z
  .object({
    synthetic: z.literal(true),
    reason: z.string().min(1),
    posting: z
      .object({
        title: z.string().min(1),
        locations: z.array(z.string()),
        workplaceType: z.enum(["remote", "hybrid", "onsite", "unknown"]),
        employmentType: z
          .enum(["full_time", "part_time", "contract", "intern", "unknown"])
          .default("full_time"),
        compMin: z.number().nullable().optional(),
        compMax: z.number().nullable().optional(),
        compCurrency: z.string().nullable().optional(),
        compPeriod: z.enum(PAY_PERIODS).nullable().optional(),
        /** Empty for a posting with no body: the case then carries the `no_body` pipeline flag. */
        descriptionHtml: z.string(),
      })
      .strict(),
    company: companyContextSchema,
  })
  .strict();

/** One enum gate: an exact value, or a list of values that are all acceptable readings. */
const oneOrMany = <T extends readonly [string, ...string[]]>(values: T) =>
  z.union([z.enum(values), z.array(z.enum(values)).min(1)]);

/**
 * Expected gate findings. Only the listed fields are graded. `workforceCut`
 * and `saleProcess` are free-text summaries in the model output, so they are
 * graded on presence: true means "non-null", false means "null".
 */
export const gateExpectationSchema = z
  .object({
    remote: oneOrMany(REMOTE_GATES).optional(),
    orgType: oneOrMany(ORG_GATES).optional(),
    leadership: oneOrMany(LEADERSHIP_GATES).optional(),
    ownership: oneOrMany(OWNERSHIP_GATES).optional(),
    travel: oneOrMany(TRAVEL_GATES).optional(),
    workforceCut: z.boolean().optional(),
    saleProcess: z.boolean().optional(),
    extremeHoursSignal: z.boolean().optional(),
    contractOrTemp: z.boolean().optional(),
    hoursPerWeek: z.number().nullable().optional(),
    payMin: z.number().nullable().optional(),
    payMax: z.number().nullable().optional(),
    payPeriod: z.enum(PAY_PERIODS).nullable().optional(),
  })
  .strict();

export type GateExpectation = z.infer<typeof gateExpectationSchema>;

export const routeSchema = z.enum(["instant", "digest", "none"]);

export const caseExpectationSchema = z
  .object({
    /** Band of the FINAL score: the model's fit score after the gate policy. */
    band: bandExpectationSchema,
    /** Optional band of the model's own fit score, before any ceiling or adjustment. */
    modelBand: bandExpectationSchema.optional(),
    /** Expected track id ("none" for a posting that fits no track), or a list of acceptable ids. */
    track: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional(),
    /** Exact set of dealbreaker ids the model should report. Graded on every case; default none. */
    dealbreakers: z.array(z.string().min(1)).default([]),
    gates: gateExpectationSchema.optional(),
    /** Route of a single reading (no double read, no freshness gate). */
    route: routeSchema.optional(),
    requiredFlags: z.array(z.string().min(1)).default([]),
    forbiddenFlags: z.array(z.string().min(1)).default([]),
    note: z.string().min(1).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const overlap = value.requiredFlags.filter((flag) => value.forbiddenFlags.includes(flag));
    if (overlap.length > 0) {
      ctx.addIssue({
        code: "custom",
        message: `flags cannot be both required and forbidden: ${overlap.join(", ")}`,
      });
    }
    const loose = (band: BandExpectation | undefined) =>
      band === "any" || (Array.isArray(band) && band.length > 1);
    if ((loose(value.band) || loose(value.modelBand)) && !value.note) {
      ctx.addIssue({
        code: "custom",
        message: 'band "any" or a list of bands requires a note saying why',
      });
    }
  });

export type CaseExpectation = z.infer<typeof caseExpectationSchema>;
export type CaseExpectationInput = z.input<typeof caseExpectationSchema>;

export const expectationsFileSchema = z
  .object({
    _comment: z.string().min(1).optional(),
    persona: z.string().min(1),
    cases: z.record(z.string(), caseExpectationSchema),
  })
  .strict();

export type ExpectationsFile = z.infer<typeof expectationsFileSchema>;

/**
 * `persona.json`: where a file persona's configuration comes from. Each path
 * is relative to the repository root; an omitted entry falls back to the
 * conventional file name inside the persona directory, and an absent optional
 * file to the shipped default. `$`-prefixed keys are comments.
 */
export const personaManifestSchema = z
  .object({
    profile: z.string().min(1).optional(),
    scoringDirectives: z.string().min(1).optional(),
    tracks: z.string().min(1).optional(),
    gatePolicy: z.string().min(1).optional(),
    filterPolicy: z.string().min(1).optional(),
    seniorityPolicy: z.string().min(1).optional(),
  })
  .strict();

export type PersonaManifest = z.infer<typeof personaManifestSchema>;

const judgeDimensionSchema = z.number().int().min(1).max(5);

export const judgeOutputSchema = z
  .object({
    decisiveFactorsNamed: judgeDimensionSchema,
    wordLimitCompliance: judgeDimensionSchema,
    scoreConsistency: judgeDimensionSchema,
    reasoning: z.string().min(1).max(500),
  })
  .strict();

export type JudgeOutput = z.infer<typeof judgeOutputSchema>;
