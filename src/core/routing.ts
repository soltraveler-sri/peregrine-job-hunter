import type { JOB_ROUTES } from "@/db/schema";
import type { FilterPolicy, LocationEligibility } from "./types";

/**
 * Routing semantics, pure and deterministic:
 *   - score ≥ instantMin (the chosen track's, else the global one) → instant
 *   - soft location → instant threshold +1
 *   - exceptional_only location → instant only at ≥ exceptionalOnlyMin
 *   - digestMin ≤ score < instant threshold → digest
 *   - below digestMin → none (stored silently)
 *   - no score (enrichment failed / cap exceeded) → digest, flagged upstream
 *
 * Freshness gate: an optional freshness input downgrades an otherwise-instant
 * route to digest when the posting's effective age (postedAt ?? firstSeenAt)
 * exceeds `maxInstantAgeMs` (default 24h). A stale "drop everything" ping is
 * worse than none.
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

/**
 * Routing is a pure function of the final score plus the freshness gate.
 * There is deliberately no deterministic suppression or promotion of roles by
 * title: the gate policy has already turned the model's findings into the
 * final score.
 */
export interface RouteOverrides {
  /**
   * Veto the instant tier regardless of score. Used for a posting no employer
   * board backs (the pipeline never asserts a role is live on an aggregator's
   * word alone) and a posting that failed a gate. Both still route to digest
   * when the score allows.
   */
  forbidInstant?: boolean;
  /**
   * The posting's title is in the strict tier, so it needs
   * `routing.strictDigestMin` to reach the digest.
   */
  strict?: boolean;
  /** The chosen track's instant threshold, replacing the global `instantMin`. */
  instantMin?: number;
  /** The chosen track's digest threshold, replacing the global `digestMin`. */
  digestMin?: number;
}

export function computeRoute(
  score: number | null,
  eligibility: LocationEligibility,
  policy: FilterPolicy,
  freshness?: RouteFreshness,
  overrides?: RouteOverrides,
): JobRoute {
  const instantMin = overrides?.instantMin ?? policy.routing.instantMin;
  const { exceptionalOnlyMin } = policy.routing;
  const baseDigestMin = overrides?.digestMin ?? policy.routing.digestMin;
  const digestMin =
    overrides?.strict && policy.routing.strictDigestMin !== undefined
      ? Math.max(baseDigestMin, policy.routing.strictDigestMin)
      : baseDigestMin;

  if (score === null) return "digest"; // enrichment_failed / cap_exceeded

  const instantThreshold =
    eligibility === "exceptional_only"
      ? // A track's own instant bar never makes an exceptional-only location easier.
        overrides?.instantMin !== undefined
        ? Math.max(exceptionalOnlyMin, instantMin)
        : exceptionalOnlyMin
      : eligibility === "soft"
        ? instantMin + 1
        : instantMin;

  if (score >= instantThreshold && !overrides?.forbidInstant) {
    if (freshness) {
      const maxAge = freshness.maxInstantAgeMs ?? INSTANT_FRESHNESS_MS;
      if (freshness.now.getTime() - freshness.effectiveAt.getTime() > maxAge) {
        return "digest"; // late alert suppressed
      }
    }
    return "instant";
  }
  if (score >= digestMin) return "digest";
  return "none";
}
