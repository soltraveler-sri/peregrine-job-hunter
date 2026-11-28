import { and, asc, desc, eq, gt, inArray, isNull } from "drizzle-orm";
import { getDb } from "@/db/client";
import { companies, jobs, type JobRecord } from "@/db/schema";
import { getUsageThisWeek } from "@/llm/caps";
import { applyFilter, titlePrescreen } from "./filter";
import { bodyRule, withBodyFlag } from "./body-rule";
import { effectivePostedAt, HOUR_MS } from "./freshness";
import { normalizeJob, type ClassifyFn } from "./normalize";
import type { EnrichmentHook } from "./pipeline";
import type { FilterPolicy } from "./types";

/**
 * Surface-existing pass.
 *
 * The freshness gate (§5.6) grounds a company's entire back-catalog as `stale`
 * on its FIRST poll (baseline), so a newly-added/converted watchlist company's
 * CURRENT open roles are never alerted — only future postings are. That is the
 * right no-flood default, but it hides exactly the roles the user added the
 * company to see. This is the one-time correction: for ACTIVE (board-polled)
 * companies, re-evaluate their stale-grounded roles, score the in-criteria ones,
 * and route them to DIGEST only — never an instant "drop everything" ping for a
 * role that has been open a while. A single review of what's already open; then
 * steady-state freshness takes over.
 *
 * Guardrails:
 *  - ACTIVE companies only (status='active') — discovered/unpromoted companies
 *    are NOT on the watchlist, so their roles are never surfaced here.
 *  - DIGEST-capped: routing is forced through computeRoute with
 *    maxInstantAgeMs=0, so a high score on an existing posting downgrades to
 *    digest (and the enrichment hook therefore never fires a Slack alert).
 *  - Cap-safe + idempotent: re-stamps each job's real filterOutcome so it leaves
 *    the candidate set, and stops while a cap reserve remains (like backfill §6).
 *  - Per-company cap (newest-first) so one big back-catalog can't flood a digest.
 */

export const SURFACE_RESERVE = 5;
const DEFAULT_PER_COMPANY_CAP = 25;

export interface SurfaceExistingOptions {
  policy: FilterPolicy;
  enrich: EnrichmentHook;
  classify?: ClassifyFn;
  now: Date;
  /** Absolute Date.now() deadline; stops cleanly when reached. */
  deadlineMs: number;
  /** Restrict to a single company (id). Omit to sweep all active companies. */
  companyId?: string;
  /** Max roles surfaced per company, newest-first. Default 25. */
  perCompanyCap?: number;
  /** Enrichment-cap headroom never strip-mined below this. Default 5. */
  reserve?: number;
  /** Preview only — count what WOULD be surfaced, write nothing, spend no caps. */
  dryRun?: boolean;
  /**
   * Which grounded roles to review: `stale` (the default, a company's
   * baseline back-catalog) or `title_mismatch` (open roles the title net
   * rejected before it widened, so a role already fetched is read once under
   * the current net).
   */
  source?: "stale" | "title_mismatch";
  /** For `title_mismatch`: how far back to look. Default 14 days. */
  sinceDays?: number;
}

export interface SurfaceExistingResult {
  companiesTouched: number;
  staleCandidates: number;
  surfacedToDigest: number;
  scoredNone: number;
  reclassifiedOut: number;
  enrichmentsUsed: number;
  stoppedOnCap: boolean;
}

export async function surfaceExistingRoles(
  opts: SurfaceExistingOptions,
): Promise<SurfaceExistingResult> {
  const db = getDb();
  const reserve = opts.reserve ?? SURFACE_RESERVE;
  const perCompanyCap = opts.perCompanyCap ?? DEFAULT_PER_COMPANY_CAP;
  const result: SurfaceExistingResult = {
    companiesTouched: 0,
    staleCandidates: 0,
    surfacedToDigest: 0,
    scoredNone: 0,
    reclassifiedOut: 0,
    enrichmentsUsed: 0,
    stoppedOnCap: false,
  };

  // Candidate grounded roles at ACTIVE companies, newest-first within each company.
  const source = opts.source ?? "stale";
  let candidates: Array<{ job: JobRecord; companyId: string }>;
  if (source === "stale") {
    candidates = await db
      .select({ job: jobs, companyId: companies.id })
      .from(jobs)
      .innerJoin(companies, eq(companies.id, jobs.companyId))
      .where(
        and(
          eq(jobs.filterOutcome, "stale"),
          eq(companies.status, "active"),
          ...(opts.companyId ? [eq(companies.id, opts.companyId)] : []),
        ),
      )
      .orderBy(asc(companies.id), desc(jobs.firstSeenAt));
  } else {
    // Open roles only, titles first: a full-row read over two weeks of
    // rejected titles is more than the HTTP driver returns in one response,
    // and only titles the current net admits are worth loading.
    const since = new Date(opts.now.getTime() - (opts.sinceDays ?? 14) * 24 * HOUR_MS);
    const titles = await db
      .select({ id: jobs.id, title: jobs.title })
      .from(jobs)
      .innerJoin(companies, eq(companies.id, jobs.companyId))
      .where(
        and(
          eq(jobs.filterOutcome, "title_mismatch"),
          isNull(jobs.closedAt),
          gt(jobs.firstSeenAt, since),
          eq(companies.status, "active"),
          ...(opts.companyId ? [eq(companies.id, opts.companyId)] : []),
        ),
      );
    const ids = titles.filter((t) => titlePrescreen(t.title, opts.policy) === null).map((t) => t.id);
    candidates = [];
    for (let i = 0; i < ids.length; i += 25) {
      candidates.push(
        ...(await db
          .select({ job: jobs, companyId: companies.id })
          .from(jobs)
          .innerJoin(companies, eq(companies.id, jobs.companyId))
          .where(inArray(jobs.id, ids.slice(i, i + 25)))),
      );
    }
    candidates.sort(
      (a, b) => a.companyId.localeCompare(b.companyId) || b.job.firstSeenAt.getTime() - a.job.firstSeenAt.getTime(),
    );
  }

  result.staleCandidates = candidates.length;
  const perCompany = new Map<string, number>();
  const touched = new Set<string>();

  for (const { job, companyId } of candidates) {
    if (Date.now() >= opts.deadlineMs) break;
    const seen = perCompany.get(companyId) ?? 0;
    if (seen >= perCompanyCap) continue;
    perCompany.set(companyId, seen + 1);

    // The live path's body rule. A lazy board's row still inside
    // its hold waits for its body; any other bodiless row is judged on its
    // title with `no_body`, never silently.
    const rule = bodyRule(job, opts.now);
    if (rule === "hold" && !opts.dryRun) {
      await db.update(jobs).set({ filterOutcome: "awaiting_description", filterFlags: [] }).where(eq(jobs.id, job.id));
      continue;
    }

    // Re-run normalization + the (now recall-first) filter on the grounded role.
    const classifyOk =
      opts.classify && (await getUsageThisWeek()).classifier.remaining > reserve;
    const normalization = await normalizeJob(
      {
        title: job.title,
        locations: job.locations,
        descriptionHtml: job.descriptionHtml,
        workplaceType: job.workplaceType,
      },
      opts.policy,
      classifyOk ? opts.classify : undefined,
    );
    const filter = applyFilter(
      {
        title: job.title,
        employmentType: job.employmentType,
        locationEligibility: normalization.locationEligibility,
        // The body and the source's arrangement, so the contingent net and
        // the wide-net prescreen see what the live path sees.
        descriptionHtml: job.descriptionHtml,
        workplaceType: job.workplaceType,
      },
      opts.policy,
    );

    if (opts.dryRun) {
      touched.add(companyId);
      if (filter.outcome === "passed") result.surfacedToDigest += 1;
      else result.reclassifiedOut += 1;
      continue;
    }

    // Persist the real outcome — the role is no longer 'stale', so it leaves the
    // candidate set whether it passes or not (idempotent re-runs).
    await db
      .update(jobs)
      .set({
        workplaceType: normalization.workplaceType,
        locationEligibility: normalization.locationEligibility,
        normalizationMethod: normalization.method,
        normalizationConfidence: normalization.confidence,
        normalizationRule: normalization.rule,
        filterOutcome: filter.outcome,
        filterFlags: withBodyFlag(filter.flags, rule),
      })
      .where(eq(jobs.id, job.id));
    touched.add(companyId);

    if (filter.outcome !== "passed") {
      result.reclassifiedOut += 1;
      continue;
    }

    // In-criteria → score it, but cap routing to digest: maxInstantAgeMs=0 means
    // any non-future posting downgrades instant→digest in computeRoute, so the
    // enrichment hook routes digest/none and never sends a Slack alert.
    if ((await getUsageThisWeek()).enrichment.remaining <= reserve) {
      result.stoppedOnCap = true;
      break;
    }
    const updated: JobRecord = {
      ...job,
      workplaceType: normalization.workplaceType,
      locationEligibility: normalization.locationEligibility,
      filterOutcome: "passed",
      filterFlags: withBodyFlag(filter.flags, rule),
    };
    const { llmCalled } = await opts.enrich({
      job: updated,
      locationEligibility: normalization.locationEligibility,
      flags: withBodyFlag(filter.flags, rule),
      freshness: {
        effectiveAt: effectivePostedAt(updated, { isBaselinePoll: false }) ?? job.firstSeenAt,
        now: opts.now,
        maxInstantAgeMs: 0, // force digest-or-none; never a late instant ping
      },
    });
    if (!llmCalled) {
      // Cap consumed mid-call by a concurrent live run — stop and retry later.
      result.stoppedOnCap = true;
      break;
    }
    result.enrichmentsUsed += 1;

    const [routed] = await db.select({ route: jobs.route }).from(jobs).where(eq(jobs.id, job.id));
    if (routed?.route === "digest") result.surfacedToDigest += 1;
    else result.scoredNone += 1;
  }

  result.companiesTouched = touched.size;
  return result;
}
