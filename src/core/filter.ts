import type { FILTER_OUTCOMES } from "@/db/schema";
import type { EmploymentType, FilterPolicy, LocationEligibility } from "./types";

/**
 * Rules filter (docs/history/DESIGN.md §7) — deterministic, applied to new jobs after
 * normalization. Semantics:
 *   - hardExclude title match (substring term OR hardExcludePatterns regex) →
 *     stored, never enriched, never notified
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
 * Regex hard exclusions, for title shapes a substring cannot express. Compiled
 * per call rather than cached: the list is a handful of entries and the policy
 * is user-editable, so a stale cache would be a worse bug than the work.
 * An invalid source cannot reach here (the policy schema refuses it), but a
 * throw is still contained so one bad pattern cannot sink a poll.
 */
export function titleMatchesPattern(title: string, source: string): boolean {
  try {
    return new RegExp(source, "i").test(title);
  } catch {
    return false;
  }
}

/**
 * The title with parenthetical and bracketed qualifiers removed, which is the
 * part that names the POSITION.
 *
 * Exclusions match against this rather than the whole title, deliberately, and
 * the include net still matches the whole title. The asymmetry is the point:
 * an exclusion false positive hides a real job forever and silently, so
 * exclusion wants precision, while the include net is a coarse recall-first
 * gate and wants breadth.
 *
 * For example, with "manager" excluded, "Data Scientist (Manager Track)" is
 * a data scientist seat with a note about the ladder, and hiding it because
 * the word appears in a parenthetical is exactly the overcorrection to avoid.
 * "Analytics Manager" is a different thing: there the term IS the position,
 * and it stays excluded. So does "Data Science Manager - Platform", which
 * does not put the excluded term in a qualifier.
 *
 * Falls back to the full title when stripping would leave nothing.
 */
export function roleHead(title: string): string {
  const head = title
    .replace(/\([^)]*\)/g, " ")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/\{[^}]*\}/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return head.length > 0 ? head : title;
}

/** A core title (see `coreTerms`). Matched on the whole title. */
export function isCoreTitle(title: string, policy: FilterPolicy): boolean {
  if ((policy.title.strictTerms ?? []).some((term) => titleMatches(title, term))) return false;
  return (policy.title.coreTerms ?? []).some((term) => titleMatches(title, term));
}

/**
 * The never-term a title carries, or null. Matched on the role head, like
 * every exclusion, and cancelled by a core term anywhere in the title, so a
 * core title with a never-term angle is still a core title.
 */
export function neverTitleTerm(title: string, policy: FilterPolicy): string | null {
  const never = policy.title.neverTerms ?? [];
  if (never.length === 0) return null;
  const head = roleHead(title);
  const term = never.find((t) => titleMatches(head, t));
  if (!term) return null;
  return isCoreTitle(title, policy) ? null : term;
}

function hardExcluded(title: string, policy: FilterPolicy): boolean {
  const head = roleHead(title);
  if (neverTitleTerm(title, policy)) return true;
  if (policy.title.hardExclude.some((term) => titleMatches(head, term))) return true;
  if ((policy.title.hardExcludeFullTitle ?? []).some((term) => titleMatches(title, term)))
    return true;
  return (policy.title.hardExcludePatterns ?? []).some((source) =>
    titleMatchesPattern(head, source),
  );
}

/**
 * Flags for title terms the policy prices rather than excludes, such as
 * `<flag>:<term>` for every `flagTerms` family the title matches. One flag
 * per family, naming the first term that matched, and matched on the role
 * head for the same reason exclusions are: a qualifier names an angle, not
 * the position.
 */
export function titleTermFlags(title: string, policy: FilterPolicy): string[] {
  const head = roleHead(title);
  const flags: string[] = [];
  for (const [flag, terms] of Object.entries(policy.title.flagTerms ?? {})) {
    const term = terms.find((t) => titleMatches(head, t));
    if (term) flags.push(`${flag}:${term}`);
  }
  return flags;
}

export interface FilterInput {
  title: string;
  employmentType: EmploymentType;
  locationEligibility: LocationEligibility;
  /** Used by the contingent include net and the body prescreen hints. */
  descriptionHtml?: string | null;
  /** Structured arrangement, when the source states it. Used by the body prescreen hints. */
  workplaceType?: string | null;
}

/**
 * Deterministic title gate, decided BEFORE location is ever computed. Returns
 * the terminal outcome when the title alone rejects the job (hardExclude match,
 * or no include match), else null (the title is acceptable and the full filter
 * should continue). The pipeline uses this to skip the expensive location
 * classifier for jobs that can never pass on title — a title/type rejection is
 * fixed before location matters, so classifying their location is pure waste
 * (most postings on a board fail on title). Same title
 * logic as applyFilter, so outcomes never diverge.
 */
export function titlePrescreen(
  title: string,
  policy: FilterPolicy,
  context: ContingentContext = {},
): "hard_excluded" | "title_mismatch" | null {
  if (hardExcluded(title, policy)) return "hard_excluded";
  if (!titleIncluded(title, policy, context)) return "title_mismatch";
  return null;
}

/** What a caller knows about a posting beyond its title, for the contingent net. */
export interface ContingentContext {
  employmentType?: EmploymentType | string | null;
  descriptionHtml?: string | null;
}

const CONTINGENT_TITLE =
  /\b(?:part[- ]?time|fractional|freelance|contract(?:or)?|temporary|temp|consultant|hourly|pt|fixed[- ]term|\d{1,2}[- ]month)\b/i;
const CONTINGENT_BODY = /\bpart[- ]time\b|\bfractional\b|\bretainer\b|\bhourly (?:rate|role|position|contract)\b/i;
const WEEKLY_HOURS = /\b(\d{1,2})\s*(?:(?:-|to|–)\s*(\d{1,2})\s*)?hours?\s*(?:per|a|\/)\s*week\b/i;

/**
 * Whether a posting shows contingent-work evidence: the gate on the
 * `contingentInclude` title terms. Deliberately cheap and title-first, since it
 * also runs in the feed prescreen before a posting is stored.
 */
export function hasContingentEvidence(title: string, context: ContingentContext = {}): boolean {
  if (CONTINGENT_TITLE.test(title)) return true;
  const type = (context.employmentType ?? "").toString().toLowerCase();
  if (type === "part_time" || type === "contract" || type === "temporary") return true;
  const body = (context.descriptionHtml ?? "").replace(/<[^>]+>/g, " ");
  if (CONTINGENT_BODY.test(body)) return true;
  const hours = WEEKLY_HOURS.exec(body);
  if (hours) {
    const top = Number(hours[2] ?? hours[1]);
    if (top > 0 && top < 35) return true;
  }
  return false;
}

/**
 * Whether a title could pass the title filter once its body is known: not
 * hard-excluded, and matched by an include term or a contingent
 * term (whose body evidence cannot be judged yet). Used to decide which
 * postings are worth a description fetch.
 */
export function titleMayPass(title: string, policy: FilterPolicy): boolean {
  if (hardExcluded(title, policy)) return false;
  if (policy.title.include.some((term) => titleMatches(title, term))) return true;
  return (policy.title.contingentInclude ?? []).some((term) => titleMatches(title, term));
}

/** The include net: the ordinary terms, or a contingent term with evidence. */
function titleIncluded(title: string, policy: FilterPolicy, context: ContingentContext): boolean {
  if (policy.title.include.some((term) => titleMatches(title, term))) return true;
  return contingentIncluded(title, policy, context);
}

function contingentIncluded(title: string, policy: FilterPolicy, context: ContingentContext): boolean {
  const contingent = policy.title.contingentInclude ?? [];
  return (
    contingent.length > 0 &&
    contingent.some((term) => titleMatches(title, term)) &&
    hasContingentEvidence(title, context)
  );
}

/**
 * The trial (`wideNetTerms`) term that alone admitted this title, or null.
 * Null when any established include term matches or the contingent net
 * admits it: those postings would be in scope without the trial terms.
 */
export function wideNetOnlyTerm(
  title: string,
  policy: FilterPolicy,
  context: ContingentContext = {},
): string | null {
  const wide = new Set((policy.title.wideNetTerms ?? []).map((t) => t.toLowerCase()));
  if (wide.size === 0) return null;
  const matched = policy.title.include.filter((term) => titleMatches(title, term));
  if (matched.length === 0 || matched.some((term) => !wide.has(term.toLowerCase()))) return null;
  if (contingentIncluded(title, policy, context)) return null;
  return matched[0];
}

/**
 * Body prescreen rules. Each pattern needs the statement itself, not a word
 * near it, because what they find is evidence for the model rather than a
 * drop: a posting a trial term alone admitted carries `prescreen_hint:*`
 * flags naming what its body states (see prescreenHints). Hybrid wording is
 * not "on-site": "two days a week in our office" or an on-site sentence that
 * also counts days or says hybrid is not flagged.
 */
const PRESCREEN_RULES: Array<{ reason: string; pattern: RegExp; unlessNearby?: RegExp }> = [
  {
    reason: "direct reports",
    pattern:
      /\b(?:manag|lead|supervis|oversee|build)(?:e|es|ing)?\s+(?:and\s+(?:develop|grow|mentor)\s+)?a\s+team\s+of\s+(?:\d+|two|three|four|five|six|seven|eight|nine|ten)\b|\bdirect\s+reports?\b|\bpeople\s+manager\b|\bmanage\s+(?:a|the)\s+team\s+of\b/i,
  },
  {
    reason: "on-site required",
    pattern:
      /\b(?:this\s+(?:is\s+an?\s+|role\s+is\s+|position\s+is\s+)(?:fully\s+)?(?:on[- ]?site|in[- ]office)\b)|\b(?:on[- ]?site|in[- ]office)\s+(?:presence\s+)?(?:is\s+)?required\b|\b(?:must|required\s+to)\s+(?:be\s+able\s+to\s+)?(?:work|be|report)\s+(?:on[- ]?site|in\s+(?:the|our)\s+office)\b/i,
    // The same sentence counting days or saying hybrid is a hybrid seat.
    unlessNearby: /\bhybrid\b|\b(?:\d|one|two|three|four)\s+days?\b|\bdays?\s+(?:a|per)\s+week\b/i,
  },
];

/** The first body prescreen reason the posting states, or null. */
export function bodyPrescreen(input: {
  descriptionHtml?: string | null;
  workplaceType?: string | null;
}): string | null {
  return prescreenReasons(input)[0] ?? null;
}

/** Every prescreen rule the posting states, in rule order ("on-site required" first when structured). */
function prescreenReasons(input: { descriptionHtml?: string | null; workplaceType?: string | null }): string[] {
  const reasons: string[] = [];
  if ((input.workplaceType ?? "").toLowerCase() === "onsite") reasons.push("on-site required");
  const body = (input.descriptionHtml ?? "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ");
  for (const rule of PRESCREEN_RULES) {
    if (reasons.includes(rule.reason)) continue;
    const global = new RegExp(rule.pattern.source, rule.pattern.flags.includes("g") ? rule.pattern.flags : `${rule.pattern.flags}g`);
    for (const match of body.matchAll(global)) {
      // "You will not manage a team of 3" states the opposite shape.
      const before = body.slice(Math.max(0, match.index - 24), match.index);
      if (NEGATION_BEFORE.test(before)) continue;
      if (rule.unlessNearby && rule.unlessNearby.test(sentenceAround(body, match.index, match[0].length))) continue;
      reasons.push(rule.reason);
      break;
    }
  }
  return reasons;
}

const PRESCREEN_HINTS: Record<string, string> = {
  "on-site required": "prescreen_hint:onsite",
  "direct reports": "prescreen_hint:direct_reports",
};

/**
 * The prescreen's findings as evidence for the model. The posting is scored
 * like any other and the gate policy decides what on-site work or direct
 * reports cost, so the hit is visible rather than a hidden drop; the flags
 * tell the model where to look.
 */
export function prescreenHints(input: { descriptionHtml?: string | null; workplaceType?: string | null }): string[] {
  return prescreenReasons(input).map((reason) => PRESCREEN_HINTS[reason]);
}

/** The sentence a match sits in, bounded by periods, semicolons or line breaks. */
function sentenceAround(body: string, index: number, length: number): string {
  const start = Math.max(body.lastIndexOf(".", index), body.lastIndexOf(";", index), body.lastIndexOf("\n", index)) + 1;
  const ends = [".", ";", "\n"].map((c) => body.indexOf(c, index + length)).filter((i) => i >= 0);
  return body.slice(start, ends.length ? Math.min(...ends) : body.length);
}

const NEGATION_BEFORE = /\b(?:not|no|never|without|nor)\s+(?:\w+\s+)?$|n't\s+(?:\w+\s+)?$/i;

export function applyFilter(input: FilterInput, policy: FilterPolicy): FilterResult {
  const flags: string[] = [];

  if (hardExcluded(input.title, policy)) {
    return { outcome: "hard_excluded", flags };
  }

  if (!titleIncluded(input.title, policy, input)) {
    return { outcome: "title_mismatch", flags };
  }

  if (policy.title.softExclude.some((term) => titleMatches(input.title, term))) {
    flags.push("senior_title");
  }

  flags.push(...titleTermFlags(input.title, policy));

  // Everything outside the core titles is in the strict tier, which routing
  // holds to a higher Slack bar.
  if ((policy.title.coreTerms ?? []).length > 0 && !isCoreTitle(input.title, policy)) flags.push("tier:strict");

  // A posting only a trial term admitted is marked, and what the body
  // prescreen finds rides along as evidence. (`ic_prescreen_dropped` remains
  // a stored outcome name; nothing assigns it now.)
  const wideNet = wideNetOnlyTerm(input.title, policy, input);
  if (wideNet) {
    flags.push(`wide_net_title:${wideNet}`);
    flags.push(...prescreenHints(input));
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
    flags.push("exceptional_location");
  }
  if (input.locationEligibility === "soft") {
    flags.push("soft_location");
  }

  return { outcome: "passed", flags };
}
