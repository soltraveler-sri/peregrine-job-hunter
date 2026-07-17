import type { FILTER_OUTCOMES } from "@/db/schema";
import type { EmploymentType, FilterPolicy, LocationEligibility } from "./types";

/**
 * Rules filter (DESIGN.md §7) — deterministic, applied to new jobs after
 * normalization. Semantics:
 *   - hardExclude title match → stored, never enriched, never notified
 *   - softExclude match → still enriched, flagged (senior_title)
 *   - no include match → title_mismatch (outside the configured title net)
 *   - employment type outside policy → wrong_type ("unknown" passes — most
 *     boards don't expose it and §2.3 says deterministic-first, not
 *     deterministic-overreach)
 *   - ineligible location → ineligible_location
 *   - unknown eligibility → passes with a location_unknown flag (the
 *     classifier was capped/unsure; enrichment can weigh it)
 */

export type FilterOutcome = (typeof FILTER_OUTCOMES)[number];

export interface FilterResult {
  outcome: FilterOutcome;
  flags: string[];
}

/**
 * Case-insensitive match: word-boundary where sensible, substring for terms
 * with punctuation. Exported so the feed prescreen (DESIGN-V2 §5.3) keys off
 * the exact same title logic as the full filter — no drift.
 */
export function titleMatches(title: string, term: string): boolean {
  const lowerTitle = title.toLowerCase();
  const lowerTerm = term.toLowerCase();
  if (/^[a-z0-9 ]+$/.test(lowerTerm)) {
    return new RegExp(`\\b${lowerTerm.replace(/ /g, "\\s+")}\\b`).test(lowerTitle);
  }
  return lowerTitle.includes(lowerTerm);
}

/**
 * Match titles eligible for deterministic escalation using the configured
 * regex-source vocabulary. Word boundaries preserve the starter policy's
 * product-first behavior without hardcoding its phrase here.
 */
export function isGenuinePmTitle(title: string, policy: FilterPolicy): boolean {
  return policy.title.corePatterns.some((source) =>
    new RegExp(`\\b(?:${source})\\b`, "i").test(title),
  );
}

/**
 * Deterministic seniority detection uses the same configured soft-exclude
 * vocabulary that produces the `senior_title` display flag. Punctuation is
 * normalized for terms such as `sr.` so policy-driven routing preserves the
 * intended `Sr`/`Sr.` equivalence.
 */
export function isSeniorTitle(title: string, policy: FilterPolicy): boolean {
  const normalize = (value: string) =>
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  const normalizedTitle = normalize(title);
  return policy.title.softExclude.some(
    (term) =>
      titleMatches(title, term) ||
      (normalize(term).length > 0 && titleMatches(normalizedTitle, normalize(term))),
  );
}

export interface FilterInput {
  title: string;
  employmentType: EmploymentType;
  locationEligibility: LocationEligibility;
}

/**
 * Deterministic title gate, decided BEFORE location is ever computed. Returns
 * the terminal outcome when the title alone rejects the job (hardExclude match,
 * or no include match), else null (the title is acceptable and the full filter
 * should continue). The pipeline uses this to skip the expensive location
 * classifier for jobs that can never pass on title — a title/type rejection is
 * fixed before location matters, so classifying their location is pure waste
 * (in prod ~97% of classifier calls were on title-rejected jobs). Same title
 * logic as applyFilter, so outcomes never diverge.
 */
export function titlePrescreen(
  title: string,
  policy: FilterPolicy,
): "hard_excluded" | "title_mismatch" | null {
  if (policy.title.hardExclude.some((term) => titleMatches(title, term)))
    return "hard_excluded";
  if (!policy.title.include.some((term) => titleMatches(title, term))) return "title_mismatch";
  return null;
}

export function applyFilter(input: FilterInput, policy: FilterPolicy): FilterResult {
  const flags: string[] = [];

  if (policy.title.hardExclude.some((term) => titleMatches(input.title, term))) {
    return { outcome: "hard_excluded", flags };
  }

  if (!policy.title.include.some((term) => titleMatches(input.title, term))) {
    return { outcome: "title_mismatch", flags };
  }

  if (policy.title.softExclude.some((term) => titleMatches(input.title, term))) {
    flags.push("senior_title");
  }

  if (
    input.employmentType !== "unknown" &&
    !policy.employmentTypes.includes(input.employmentType)
  ) {
    return { outcome: "wrong_type", flags };
  }

  if (input.locationEligibility === "ineligible") {
    return { outcome: "ineligible_location", flags };
  }
  if (input.locationEligibility === "unknown") {
    flags.push("location_unknown");
  }
  if (input.locationEligibility === "exceptional_only") {
    flags.push("ny_exception");
  }
  if (input.locationEligibility === "soft") {
    flags.push("soft_location");
  }

  return { outcome: "passed", flags };
}
