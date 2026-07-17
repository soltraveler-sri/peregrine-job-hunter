import { eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { companies, enrichments, jobs, type JobRecord } from "@/db/schema";
import type { LocationEligibility } from "@/core/types";
import { computeRoute, computeEscalation } from "@/core/routing";
import {
  getFilterPolicy,
  getLlmModels,
  getScoringDirectives,
  getSeniorityPolicy,
} from "@/core/settings";
import type { EnrichmentContext, EnrichmentHook } from "@/core/pipeline";
import { recordUsage, tryConsume } from "./caps";
import { enrichJob } from "./enrich";
import { loadReadyProfile, ProfileNotReadyError, type ReadyProfile } from "./profile";

/**
 * DB-side wrapper around the pure enrichment function (DESIGN.md §8):
 * cap check → Sonnet call → enrichments row + route on the job. Replaces
 * the PR-3 no-op at the pipeline's enrichment call site.
 *
 * Cap exceeded → no API call, enrichments row with score=null and a
 * cap_exceeded flag, route=digest. Parse failure after retry → same shape
 * with enrichment_failed. Slack sending stays out (PR-5) — route=instant is
 * only marked here.
 */

function flagsToObject(flagList: string[]): Record<string, true> {
  return Object.fromEntries(flagList.map((flag) => [flag, true as const]));
}

async function persist(
  job: JobRecord,
  eligibility: LocationEligibility,
  params: {
    score: number | null;
    rationale?: string;
    flags: string[];
    model?: string;
    tokensIn?: number;
    tokensOut?: number;
  },
  route: "instant" | "digest" | "none",
): Promise<void> {
  const db = getDb();
  await db.insert(enrichments).values({
    jobId: job.id,
    score: params.score,
    rationale: params.rationale ?? null,
    flags: flagsToObject(params.flags),
    model: params.model ?? null,
    tokensIn: params.tokensIn ?? null,
    tokensOut: params.tokensOut ?? null,
  });
  await db.update(jobs).set({ route }).where(eq(jobs.id, job.id));
}

export async function createEnrichmentHook(): Promise<EnrichmentHook> {
  // Loaded once per poll run, not per job.
  const profile: ReadyProfile = await loadReadyProfile();
  const [policy, seniorityPolicy, models, scoringDirectives] = await Promise.all([
    getFilterPolicy(),
    getSeniorityPolicy(),
    getLlmModels(),
    getScoringDirectives(),
  ]);
  const db = getDb();

  return async (ctx: EnrichmentContext) => {
    const { job, locationEligibility, flags, freshness } = ctx;

    const consume = await tryConsume("enrichment");
    if (!consume.allowed) {
      await persist(
        job,
        locationEligibility,
        { score: null, flags: [...flags, "cap_exceeded"] },
        computeRoute(null, locationEligibility, policy),
      );
      return { llmCalled: false };
    }

    const [company] = await db
      .select()
      .from(companies)
      .where(eq(companies.id, job.companyId))
      .limit(1);

    const result = await enrichJob({
      job: {
        title: job.title,
        locations: job.locations,
        workplaceType: job.workplaceType,
        locationEligibility,
        compMin: job.compMin,
        compMax: job.compMax,
        compCurrency: job.compCurrency,
        descriptionHtml: job.descriptionHtml,
      },
      company: {
        name: company?.name ?? "(unknown)",
        tier: company?.tier ?? "B",
        industryTags: company?.industryTags ?? [],
        stage: company?.stage ?? null,
        notes: company?.notes ?? null,
      },
      flags,
      profile,
      model: models.enrichment,
      scoringDirectives,
    });
    await recordUsage("enrichment", result.model, result.tokensIn, result.tokensOut);

    if (!result.output) {
      await persist(
        job,
        locationEligibility,
        {
          score: null,
          flags: [...flags, "enrichment_failed"],
          model: result.model,
          tokensIn: result.tokensIn,
          tokensOut: result.tokensOut,
        },
        computeRoute(null, locationEligibility, policy),
      );
      return { llmCalled: true };
    }

    // Seniority is model-first: prompt calibration — not a deterministic cap —
    // decides where senior roles score, so a senior role rated at the instant
    // bar still alerts. The only code-side seniority rule
    // is the scope of the accessible-PM BOOST: it keeps force-promoting
    // sub-senior PM roles, and fires for senior titles only at a genuinely
    // small startup (routing.ts).
    const gate = computeEscalation({
      title: job.title,
      minPmYearsRequired: result.output.minPmYearsRequired,
      companyScale: result.output.companyScale,
      score: result.output.score,
      digestMin: policy.routing.digestMin,
      filterPolicy: policy,
      seniorityPolicy,
    });

    // Freshness gate (§5.5–5.6): both live and backfill set ctx.freshness, so
    // a high score (or an escalated role) on a posting past the instant-age
    // window routes to digest instead of an instant "drop everything" ping.
    const route = computeRoute(
      result.output.score,
      locationEligibility,
      policy,
      freshness,
      gate,
    );
    await persist(
      job,
      locationEligibility,
      {
        score: result.output.score,
        rationale: result.output.rationale,
        flags: [
          ...flags,
          ...result.output.flags,
          // Observability: the model's scale judgment, auditable per-job in the
          // UI (the input that scopes the escalation boost for senior titles).
          `company_scale_${result.output.companyScale}`,
        ],
        model: result.model,
        tokensIn: result.tokensIn,
        tokensOut: result.tokensOut,
      },
      route,
    );

    if (route === "instant") {
      // Real send (PR-5). Failures are recorded on the notifications row
      // and never crash the poll (§9); the (jobId, type) constraint makes
      // overlapping runs single-send.
      try {
        const { sendInstantAlert } = await import("@/notify/slack");
        const outcome = await sendInstantAlert({
          ...job,
          locationEligibility,
          filterFlags: flags,
        });
        // Log the posting age of every alert (DESIGN-V2 §5.6 visibility): a
        // healthy stream stays minutes-to-hours; a regression would show days.
        const effectivePosted = job.postedAt ?? job.firstSeenAt;
        console.log(
          JSON.stringify({
            at: "instantAlert",
            jobId: job.id,
            outcome,
            postedAgeMin: Math.round((Date.now() - effectivePosted.getTime()) / 60_000),
            postedEstimated: !job.postedAt,
          }),
        );
      } catch (error) {
        console.error(
          JSON.stringify({
            at: "instantAlert",
            jobId: job.id,
            error: error instanceof Error ? error.message.slice(0, 200) : String(error),
          }),
        );
      }
    }
    return { llmCalled: true };
  };
}

export { ProfileNotReadyError };
