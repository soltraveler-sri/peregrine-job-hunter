import { HOUR_MS } from "./freshness";

/** Whether a stored body has any text once tags are stripped. */
export function hasDescriptionText(descriptionHtml: string | null | undefined): boolean {
  return (descriptionHtml ?? "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").trim().length > 0;
}

/**
 * Adapters that fetch a body for a posting stored without one. Only these may hold a bodiless
 * row: nothing else will ever fill it.
 */
export const LAZY_DESCRIPTION_ADAPTERS = new Set(["workday", "smartrecruiters", "breezy", "ashby"]);

/** How long a bodiless row on a lazy board waits for its body before it is scored on the title. */
export const BODY_HOLD_HOURS = 24;

export type BodyRule = "described" | "hold" | "no_body";

/**
 * What to do with a posting's body. An earlier
 * hold applied to every bodiless posting, but only the lazy boards ever fetch
 * one, so Breezy, the Ashby fallback and empty feed rows were held forever
 * with no trace. Now: a body is used; a lazy board's row waits for its body
 * for at most BODY_HOLD_HOURS; everything else is scored on the title with a
 * visible `no_body` flag. Never held without an end.
 */
export function bodyRule(
  job: { descriptionHtml: string | null | undefined; source: string; firstSeenAt: Date },
  now: Date,
): BodyRule {
  if (hasDescriptionText(job.descriptionHtml)) return "described";
  const waited = now.getTime() - job.firstSeenAt.getTime();
  if (LAZY_DESCRIPTION_ADAPTERS.has(job.source) && waited < BODY_HOLD_HOURS * HOUR_MS) return "hold";
  return "no_body";
}

/** The pipeline flags a stored row's flags lack for its body rule: `no_body`, once. */
export function withBodyFlag(flags: string[], rule: BodyRule): string[] {
  return rule === "no_body" && !flags.includes("no_body") ? [...flags, "no_body"] : flags;
}
