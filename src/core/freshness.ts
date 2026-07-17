import type { FreshnessPolicy } from "./types";

/**
 * Freshness logic (DESIGN-V2 §5.6) — pure, no I/O. The single source of truth
 * for "how old is this posting, and what is the system allowed to do with it".
 *
 * The whole product thesis is NEW postings. The pipeline's notion of "new" is
 * "a fingerprint never seen before", which is correct in steady state (a board
 * is re-diffed every 10–60 min, so a never-seen fingerprint genuinely appeared
 * within that window) but breaks on a company's FIRST poll: with no prior
 * baseline, the entire back-catalog reads as new. These functions add an
 * explicit age judgement so old postings are dropped before any model call and
 * never fire an instant alert — on the live path AND on the first poll.
 */

export const HOUR_MS = 60 * 60 * 1000;

export interface JobAgeInput {
  /** Source-provided posting time when available (the reliable clock). */
  postedAt: Date | null;
  /** When the row entered our DB — only meaningful AFTER a baseline exists. */
  firstSeenAt: Date;
}

export interface AgeContext {
  /**
   * True on a company's first successful poll (no prior `lastSuccessAt`).
   * On a baseline poll `firstSeenAt` is "now" for every row regardless of how
   * old the posting actually is, so it cannot be trusted as an age proxy.
   */
  isBaselinePoll: boolean;
}

/**
 * The timestamp age is measured from: `postedAt` if the source gave one, else
 * `firstSeenAt` — but on a baseline poll a missing `postedAt` yields `null`
 * (age is genuinely unknown), which downstream treats as stale so a freshly
 * onboarded board's back-catalog is grounded silently instead of flooding.
 */
export function effectivePostedAt(job: JobAgeInput, ctx: AgeContext): Date | null {
  if (job.postedAt) return job.postedAt;
  if (ctx.isBaselinePoll) return null;
  return job.firstSeenAt;
}

export type AgeVerdict =
  | "fresh" // within the instant window — eligible for an instant alert
  | "aging" // older than instant window but within ingest ceiling — enrich, digest only
  | "stale"; // older than ingest ceiling, or unknown age on a baseline poll — suppress

/**
 * Classify an effective posting time against the policy. `null` (unknown age)
 * is stale by construction. Future-dated postings (clock skew) read as fresh.
 */
export function ageVerdict(
  effectiveAt: Date | null,
  now: Date,
  policy: FreshnessPolicy,
): AgeVerdict {
  if (!effectiveAt) return "stale";
  const ageMs = now.getTime() - effectiveAt.getTime();
  if (ageMs > policy.maxIngestAgeHours * HOUR_MS) return "stale";
  if (ageMs > policy.instantMaxAgeHours * HOUR_MS) return "aging";
  return "fresh";
}

export interface JobFreshness {
  effectiveAt: Date | null;
  verdict: AgeVerdict;
}

/** Convenience: resolve the effective timestamp and its verdict in one call. */
export function classifyJobFreshness(
  job: JobAgeInput,
  now: Date,
  policy: FreshnessPolicy,
  ctx: AgeContext,
): JobFreshness {
  const effectiveAt = effectivePostedAt(job, ctx);
  return { effectiveAt, verdict: ageVerdict(effectiveAt, now, policy) };
}
