import type { JOB_ROUTES } from "@/db/schema";
import type { CompanyScale, FilterPolicy, LocationEligibility, SeniorityPolicy } from "./types";
import { isGenuinePmTitle, isSeniorTitle } from "./filter";

/**
 * Routing semantics (DESIGN.md §7-8), pure and deterministic:
 *   - score ≥ instantMin → instant
 *   - soft location → instant threshold +1
 *   - exceptional_only location → instant only at ≥ exceptionalOnlyMin
 *   - digestMin ≤ score < instant threshold → digest
 *   - below digestMin → none (stored silently)
 *   - no score (enrichment failed / cap exceeded) → digest, flagged upstream
 *
 * Freshness gate (DESIGN-V2 §5.5–5.6): an optional freshness input downgrades
 * an otherwise-instant route to digest when the posting's effective age exceeds
 * `maxInstantAgeMs` (default 24h). A stale "drop everything" ping is worse than
 * none. Both the live path and backfill pass freshness now — the live path was
 * previously assumed "fresh by construction", which is false on a company's
 * first poll, so the gate is unconditional and keyed off the posting's
 * effective timestamp (postedAt ?? firstSeenAt), not the ingest clock alone.
 */

export type JobRoute = (typeof JOB_ROUTES)[number];

export const INSTANT_FRESHNESS_MS = 24 * 60 * 60 * 1000;

export interface RouteFreshness {
  /** The posting's effective time (postedAt ?? firstSeenAt) — see freshness.ts. */
  effectiveAt: Date;
  now: Date;
  /** Override the 24h default (from FreshnessPolicy.instantMaxAgeHours). */
  maxInstantAgeMs?: number;
}

export interface RouteEscalation {
  /**
   * Deterministic escalation: a configured core title with an accessible
   * experience bar and a plausible fit may be escalated to `instant` below the
   * score threshold. Still subject to the freshness gate.
   */
  escalate: boolean;
}

/**
 * Seniority routing is model-first: there is deliberately no deterministic
 * suppression of senior-titled roles (an earlier over-aggressive gate starved
 * alerts entirely). The model's calibrated score decides what routes where.
 * The only deterministic piece is this
 * BOOST's scope: the force-promotion of accessible PM roles to instant does
 * not fire for a senior-titled role unless the model judged the company a
 * genuinely small startup — declining a boost, never blocking a score. A
 * senior role scored at/above the instant bar still alerts.
 *
 * Pure function of facts the enrichment extracts (`minPmYearsRequired`,
 * `companyScale`) plus the title — DB-independent, testable.
 */
export function computeEscalation(input: {
  title: string;
  /** Stated lower bound of a formal PM-experience requirement; null = unstated. */
  minPmYearsRequired: number | null;
  /** LLM-extracted company scale ("startup" = genuinely small/seed). */
  companyScale: CompanyScale;
  score: number;
  digestMin: number;
  filterPolicy: FilterPolicy;
  seniorityPolicy: SeniorityPolicy;
}): RouteEscalation {
  const accessibleYears =
    input.minPmYearsRequired === null ||
    input.minPmYearsRequired < input.seniorityPolicy.accessiblePmMaxYears;
  const senior = isSeniorTitle(input.title, input.filterPolicy);
  const smallCompany =
    input.seniorityPolicy.smallCompanyCarveOut && input.companyScale === "startup";

  // Senior roles get the boost only inside the configured small-company
  // carve-out; non-senior accessible PM roles retain the general boost.
  const escalate =
    input.seniorityPolicy.escalateAccessibleRoles &&
    isGenuinePmTitle(input.title, input.filterPolicy) &&
    accessibleYears &&
    input.score >= input.digestMin &&
    (!senior || smallCompany);

  return { escalate };
}

export function computeRoute(
  score: number | null,
  eligibility: LocationEligibility,
  policy: FilterPolicy,
  freshness?: RouteFreshness,
  escalation?: RouteEscalation,
): JobRoute {
  const { instantMin, digestMin, exceptionalOnlyMin } = policy.routing;

  if (score === null) return "digest"; // enrichment_failed / cap_exceeded (§8)

  const instantThreshold =
    eligibility === "exceptional_only"
      ? exceptionalOnlyMin
      : eligibility === "soft"
        ? instantMin + 1
        : instantMin;

  if (score >= instantThreshold || escalation?.escalate) {
    if (freshness) {
      const maxAge = freshness.maxInstantAgeMs ?? INSTANT_FRESHNESS_MS;
      if (freshness.now.getTime() - freshness.effectiveAt.getTime() > maxAge) {
        return "digest"; // late alert suppressed (§5.5–5.6)
      }
    }
    return "instant";
  }
  if (score >= digestMin) return "digest";
  return "none";
}
