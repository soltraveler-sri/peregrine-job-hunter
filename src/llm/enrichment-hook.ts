import { and, desc, eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { companies, enrichments, jobs, type JobRecord } from "@/db/schema";
import { computeRoute } from "@/core/routing";
import { isEmployerBoardUrl } from "@/core/apply-url";
import {
  applyGatePolicy,
  buildVerdictNote,
  OWNERSHIP_GATES,
  type GateVerdict,
  type OwnershipGate,
} from "@/core/scoring-gates";
import {
  getDoubleReadBeforeInstant,
  getFilterPolicy,
  getGatePolicy,
  getLlmModels,
  getScoringDirectives,
  getTracks,
} from "@/core/settings";
import { enabledTracks } from "@/core/tracks";
import {
  aboutIsFresh,
  composeCompanyAbout,
  fetchHomepageMeta,
  homepageDomain,
  theirStackCompanyFacts,
} from "@/core/company-about";
import type { FilterPolicy } from "@/core/types";
import type { CompanyRecord } from "@/db/schema";
import type { EnrichmentContext, EnrichmentHook } from "@/core/pipeline";
import { recordUsage, tryConsume } from "./caps";
import { enrichJob, type EnrichmentRequest } from "./enrich";
import { loadReadyProfile, ProfileNotReadyError, type ReadyProfile } from "./profile";

/**
 * DB-side wrapper around the pure enrichment function:
 * cap check → model call → gate policy → enrichments row + route on the job.
 *
 * The model fills typed findings and a fit score; `applyGatePolicy` turns the
 * findings into ceilings and adjustments deterministically, under the global
 * gate policy merged with the chosen track's overrides. Both numbers are
 * persisted, so "model said 8, capped at 3 because the role is on-site" is
 * legible in Slack and in the dashboard.
 *
 * Cap exceeded → no model call, an enrichments row with score=null and a
 * cap_exceeded flag, route=digest. Parse failure after retry → the same shape
 * with enrichment_failed. Provider unavailable (`deferred`) or past the poll's
 * model deadline → nothing stored; the job stays unscored for the backfill.
 */

function flagsToObject(flagList: string[]): Record<string, true> {
  return Object.fromEntries(flagList.map((flag) => [flag, true as const]));
}

async function persist(
  job: JobRecord,
  params: {
    score: number | null;
    modelScore?: number | null;
    track?: string | null;
    verdict?: Record<string, unknown>;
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
    modelScore: params.modelScore ?? null,
    track: params.track ?? null,
    verdict: params.verdict ?? null,
    rationale: params.rationale ?? null,
    flags: flagsToObject(params.flags),
    model: params.model ?? null,
    tokensIn: params.tokensIn ?? null,
    tokensOut: params.tokensOut ?? null,
  });
  await db.update(jobs).set({ route }).where(eq(jobs.id, job.id));
}

/**
 * The rationale the user reads: the model's sentence, then the generated gate
 * summary, then what the deterministic layer did to the number.
 */
export function composeRationale(modelRationale: string, verdict: GateVerdict): string {
  const note = buildVerdictNote(verdict);
  return [modelRationale.trim(), verdict.summary, note].filter(Boolean).join("\n");
}

/**
 * The location targeting as the scorer reads it. Shape-agnostic on purpose:
 * the targeting file owns its own structure, and the scorer only needs to
 * know where the candidate is and what they will accept.
 */
export function describeLocationContext(policy: Pick<FilterPolicy, "location"> | null | undefined): string | null {
  const location = (policy as { location?: unknown } | null | undefined)?.location;
  if (!location) return null;
  return `The candidate's location targeting, as configured:\n${JSON.stringify(location, null, 2)}`;
}

/**
 * The company block's `about`: cached on the company row, refreshed at most
 * every 90 days, attempted once per window whether or not a source answered.
 */
export async function ensureCompanyAbout(
  company: CompanyRecord,
  job: JobRecord,
  now: Date,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  if (aboutIsFresh(company.aboutFetchedAt, now)) return company.about ?? null;
  const db = getDb();
  let facts = job.source === "theirstack" ? theirStackCompanyFacts(job.raw) : null;
  if (!facts) {
    const [row] = await db
      .select({ raw: jobs.raw })
      .from(jobs)
      .where(and(eq(jobs.companyId, company.id), eq(jobs.source, "theirstack")))
      .orderBy(desc(jobs.firstSeenAt))
      .limit(1);
    facts = row ? theirStackCompanyFacts(row.raw) : null;
  }
  const domain = homepageDomain([company.website, company.careersUrl, facts?.domain]);
  const homepage = domain ? await fetchHomepageMeta(domain, fetchImpl) : null;
  const about = composeCompanyAbout({ theirStack: facts, homepage });
  await db.update(companies).set({ about, aboutFetchedAt: now }).where(eq(companies.id, company.id));
  return about;
}

/**
 * Which of two readings to route on. Scores on different tracks come from
 * different rulebooks, so when the readings disagree on track the lower final
 * score is used and the instant alert is forbidden either way.
 */
export function chooseReading<T extends { track: string; score: number }>(
  first: T,
  second: T,
): { chosen: "first" | "second"; trackSplit: boolean } {
  return { chosen: second.score < first.score ? "second" : "first", trackSplit: first.track !== second.track };
}

export async function createEnrichmentHook(): Promise<EnrichmentHook> {
  // Loaded once per poll run, not per job.
  const profile: ReadyProfile = await loadReadyProfile();
  const [policy, models, scoringDirectives, gatePolicy, tracks] = await Promise.all([
    getFilterPolicy(),
    getLlmModels(),
    getScoringDirectives(),
    getGatePolicy(),
    getTracks(),
  ]);
  const activeTracks = enabledTracks(tracks);
  const locationContext = describeLocationContext(policy);
  const db = getDb();
  // Once the provider reports itself unavailable, the rest of this run skips
  // the model rather than spending a cap unit per job on calls that will not
  // be made. The backfill retries on a later run.
  let providerUnavailable = false;

  return async (ctx: EnrichmentContext) => {
    const { job, locationEligibility, flags, freshness } = ctx;

    // No model call starts past the poll's model deadline. The row stays
    // `passed` and unscored; the backfill scores it.
    const pastDeadline = () => ctx.modelDeadlineMs !== undefined && Date.now() >= ctx.modelDeadlineMs;
    if (pastDeadline() || providerUnavailable) return { llmCalled: false, deferred: true };

    const consume = await tryConsume("enrichment");
    if (!consume.allowed) {
      await persist(job, { score: null, flags: [...flags, "cap_exceeded"] }, computeRoute(null, locationEligibility, policy));
      return { llmCalled: false };
    }

    const [company] = await db.select().from(companies).where(eq(companies.id, job.companyId)).limit(1);

    // What the employer sells, in its own words, cached per company.
    const about = company
      ? await ensureCompanyAbout(company, job, new Date()).catch(() => company.about ?? null)
      : null;

    // A watchlist ownership override replaces the model's ownership reading.
    const ownerOverride =
      company?.owner && (OWNERSHIP_GATES as readonly string[]).includes(company.owner)
        ? (company.owner as OwnershipGate)
        : null;

    const request: EnrichmentRequest = {
      job: {
        title: job.title,
        applyUrl: job.applyUrl,
        locations: job.locations,
        workplaceType: job.workplaceType,
        locationEligibility,
        compMin: job.compMin,
        compMax: job.compMax,
        compCurrency: job.compCurrency,
        compPeriod: job.compPeriod,
        descriptionHtml: job.descriptionHtml,
      },
      company: {
        name: company?.name ?? "(unknown)",
        tier: company?.tier ?? "B",
        industryTags: company?.industryTags ?? [],
        stage: company?.stage ?? null,
        notes: company?.notes ?? null,
        about,
      },
      flags,
      profile,
      model: models.enrichment,
      // A call still queued at the poll's model deadline is not started; the
      // result comes back deferred.
      deadlineMs: ctx.modelDeadlineMs,
      scoringDirectives,
      tracks: activeTracks,
      dealbreakers: gatePolicy.dealbreakers,
      locationContext,
    };

    // One reading: the model call, then the deterministic layer. Whether the
    // apply URL is an employer board is a string question with a right
    // answer, so it is decided here rather than asked of the model.
    const readOnce = async () => {
      const result = await enrichJob(request);
      if (result.deferred) {
        providerUnavailable = true;
        return { result, deferred: true as const, output: null, gates: null, verdict: null };
      }
      await recordUsage("enrichment", result.model, result.tokensIn, result.tokensOut);
      if (!result.output) return { result, deferred: false as const, output: null, gates: null, verdict: null };
      const gates = ownerOverride ? { ...result.output.gates, ownership: ownerOverride } : result.output.gates;
      const verdict = applyGatePolicy(
        {
          track: result.output.track,
          gates,
          dealbreakersHit: result.output.dealbreakersHit,
          modelScore: result.output.score,
          pipelineFlags: flags,
          modelFlags: result.output.flags,
          companyScale: result.output.companyScale,
          // An aggregator copy whose requisition the employer's own board
          // lists open is board-backed.
          employerBoardUrl: isEmployerBoardUrl(job.applyUrl) || flags.includes("live_on_board"),
          postedPay: { min: job.compMin, max: job.compMax, period: job.compPeriod, currency: job.compCurrency },
          workplaceType: job.workplaceType,
        },
        gatePolicy,
        activeTracks,
      );
      return { result, deferred: false as const, output: result.output, gates, verdict };
    };

    const first = await readOnce();
    if (first.deferred) return { llmCalled: false, deferred: true };
    if (!first.output || !first.verdict) {
      await persist(
        job,
        {
          score: null,
          flags: [...flags, "enrichment_failed"],
          model: first.result.model,
          tokensIn: first.result.tokensIn,
          tokensOut: first.result.tokensOut,
        },
        computeRoute(null, locationEligibility, policy),
      );
      return { llmCalled: true };
    }

    // Routing is a pure function of the FINAL score plus freshness, under the
    // chosen track's thresholds, with the verdict's instant veto.
    const routeFor = (v: GateVerdict, forbid = false) =>
      computeRoute(v.score, locationEligibility, policy, freshness, {
        forbidInstant: forbid || v.forbidInstant,
        strict: flags.includes("tier:strict"),
        instantMin: v.routing.instantMin,
        digestMin: v.routing.digestMin,
      });

    // A second reading before any instant alert: readings vary run to run, so
    // an instant alert needs two, and the posting routes on the lower verdict.
    // Both are stored. If the cap blocks the second read, the posting goes to
    // the digest rather than alerting on one reading.
    let chosen = first;
    let doubleRead: Record<string, unknown> | null = null;
    let trackSplit = false;
    let route = routeFor(first.verdict);
    let tokensIn = first.result.tokensIn;
    let tokensOut = first.result.tokensOut;
    if (route === "instant" && (await getDoubleReadBeforeInstant())) {
      const reading = (r: typeof first) => ({
        score: r.verdict?.score ?? null,
        modelScore: r.verdict?.modelScore ?? null,
        track: r.verdict?.track ?? null,
        tightestCap: r.verdict?.caps[0]?.reason ?? null,
        gates: r.gates ?? null,
        dealbreakersHit: r.output?.dealbreakersHit ?? [],
        rationale: r.output?.rationale ?? null,
      });
      // Past the deadline: leave the row unscored for the backfill, which
      // re-reads it from the start, rather than alert on one reading.
      if (pastDeadline()) return { llmCalled: true, deferred: true };
      const secondAllowed = (await tryConsume("enrichment")).allowed;
      const second = secondAllowed ? await readOnce() : null;
      if (second?.deferred) return { llmCalled: true, deferred: true };
      if (second) {
        tokensIn += second.result.tokensIn;
        tokensOut += second.result.tokensOut;
      }
      if (second?.output && second.verdict) {
        const pick = chooseReading(
          { track: first.verdict.track, score: first.verdict.score },
          { track: second.verdict.track, score: second.verdict.score },
        );
        chosen = pick.chosen === "second" ? second : first;
        trackSplit = pick.trackSplit;
        route = routeFor(chosen.verdict!, trackSplit);
        doubleRead = {
          first: reading(first),
          second: reading(second),
          used: pick.chosen,
          ...(trackSplit ? { trackSplit: true } : {}),
        };
      } else {
        route = routeFor(first.verdict, true);
        doubleRead = {
          first: reading(first),
          second: null,
          used: "first",
          unavailable: secondAllowed ? "enrichment_failed" : "cap_exceeded",
        };
      }
    }
    const output = chosen.output!;
    const verdict = chosen.verdict!;

    await persist(
      job,
      {
        score: verdict.score,
        modelScore: verdict.modelScore,
        track: verdict.track,
        verdict: {
          track: verdict.track,
          trackName: verdict.trackName,
          gates: chosen.gates ?? output.gates,
          dealbreakersHit: output.dealbreakersHit,
          dealbreakers: verdict.dealbreakers,
          ...(ownerOverride ? { ownershipSource: "watchlist" } : {}),
          ...(flags.includes("no_body") ? { noBody: true } : {}),
          // The employer board's own copy, used as the apply link.
          ...(ctx.boardApplyUrl ? { boardApplyUrl: ctx.boardApplyUrl } : {}),
          modelScore: verdict.modelScore,
          caps: verdict.caps,
          adjustments: verdict.adjustments,
          summary: verdict.summary,
          gateFailed: verdict.gateFailed,
          unverifiedLive: verdict.unverifiedLive,
          pay: verdict.pay,
          routing: verdict.routing,
          companyAbout: about,
          ...(doubleRead ? { doubleRead } : {}),
        },
        rationale: composeRationale(output.rationale, verdict),
        flags: [
          ...flags,
          ...output.flags,
          ...verdict.derivedFlags,
          `company_scale_${output.companyScale}`,
          ...(doubleRead ? ["double_read"] : []),
          ...(trackSplit ? ["double_read_track_split"] : []),
        ],
        model: chosen.result.model,
        tokensIn,
        tokensOut,
      },
      route,
    );

    if (route === "instant") {
      // Failures are recorded on the notifications row and never crash the
      // poll; the (jobId, type) constraint makes overlapping runs single-send.
      try {
        const { sendInstantAlert } = await import("@/notify/slack");
        const outcome = await sendInstantAlert({ ...job, locationEligibility, filterFlags: flags });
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
