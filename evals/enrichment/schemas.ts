import { z } from "zod";

export const scoreBandSchema = z.enum(["1-3", "4-6", "7-10", "any"]);
export type ScoreBand = z.infer<typeof scoreBandSchema>;

export const companyScaleSchema = z.enum(["startup", "midsize", "large", "unknown"]);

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
    source: z.discriminatedUnion("kind", [capturedSourceSchema, syntheticSourceSchema]),
    company: companyContextSchema.optional(),
    expectedExtractions: z
      .object({
        minPmYearsRequired: z.number().int().min(0).nullable(),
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
        descriptionHtml: z.string().min(1),
      })
      .strict(),
    company: companyContextSchema,
  })
  .strict();

export const caseExpectationSchema = z
  .object({
    band: scoreBandSchema,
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
    if (value.band === "any" && !value.note) {
      ctx.addIssue({ code: "custom", message: 'band "any" requires a note' });
    }
  });

export const expectationsFileSchema = z
  .object({
    _comment: z.string().min(1).optional(),
    persona: z.string().min(1),
    cases: z.record(z.string(), caseExpectationSchema),
  })
  .strict();

export type CaseExpectation = z.infer<typeof caseExpectationSchema>;
export type ExpectationsFile = z.infer<typeof expectationsFileSchema>;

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
