import type { FeedQuery } from "@/adapters/types";
import { DEFAULT_SOURCING_POLICY, type FilterPolicy, type SourcingPolicy } from "./types";

/**
 * Targeting: the one place feed queries are derived from the filter policy.
 *
 * Every source asks for what the policy's title net admits, so the two cannot
 * drift apart: a term added to `title.include` reaches TheirStack, the free
 * boards and Workday's scoped search in the same step, and a term removed
 * stops costing credits. Rows built here are marked `managed` and are
 * regenerated whenever the policy changes (`syncFeedQueriesFromPolicy` in
 * core/feeds.ts, and again at poll time). A user who wants a hand-tuned row
 * marks it unmanaged in the dashboard, and from then on it is left alone.
 *
 * Only targeting fields are regenerated (titles, title patterns, excludes,
 * countries, remote-only, pay floor, industry deny-list, board pages). Spend
 * and schedule fields (credit budget, first-run age, interval) and the
 * adapter cursor are the row's own and survive a regeneration.
 *
 * Pure: no I/O, no clock.
 */

/** Neutral leadership titles skipped at the source when `sourcing.excludeLeadership` is set. */
export const LEADERSHIP_EXCLUDE_PATTERNS = [
  "\\bdirector\\b",
  "\\bhead of\\b",
  "\\bvp\\b",
  "\\bvice president\\b",
  "\\bchief\\b",
];

/** Internship titles skipped at the source when `sourcing.excludeInternships` is set. */
export const INTERNSHIP_EXCLUDE_PATTERNS = ["\\bintern\\b", "\\binternship\\b"];

/** Workday runs one paginated search per term, so the list is bounded. */
export const MAX_WORKDAY_SEARCH_TERMS = 12;

/** Feed kinds whose rows take the board-style query (title keywords, no paid filters). */
export const BOARD_FEED_KINDS = new Set(["jobicy", "hiringcafe", "remoterocketship"]);

function sourcingOf(policy: FilterPolicy): SourcingPolicy {
  return { ...DEFAULT_SOURCING_POLICY, ...(policy.sourcing ?? {}) };
}

function unique(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    const key = trimmed.toLowerCase();
    if (!trimmed || seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/**
 * A title term as a phrase-accurate, case-insensitive regex source:
 * "machine learning engineer" becomes `\bmachine\s+learning\s+engineer\b`.
 * TheirStack matches plain `titles` as a bag of words in any order, which
 * buys rows the local phrase filter then drops; patterns match the phrase.
 * Word boundaries are added only at word-character edges, so "c++" and
 * "pm," stay literal.
 */
export function termToPattern(term: string): string {
  const lower = term.trim().toLowerCase();
  const escaped = lower.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  const start = /^\w/.test(lower) ? "\\b" : "";
  const end = /\w$/.test(lower) ? "\\b" : "";
  return `${start}${escaped}${end}`;
}

/** The include patterns: `corePatterns` when set, else one phrase pattern per include term. */
export function titlePatternsFor(policy: FilterPolicy): string[] {
  const core = policy.title.corePatterns ?? [];
  if (core.length > 0) return unique(core);
  return unique(titleTermsFor(policy)).map(termToPattern);
}

/**
 * The include terms a source is asked for: the title net plus the contingent
 * terms (whose contingent-work evidence is judged after the fetch).
 */
export function titleTermsFor(policy: FilterPolicy): string[] {
  return unique([...policy.title.include, ...(policy.title.contingentInclude ?? [])]);
}

/** Whether a pattern would match one of the include terms, which would cancel that include server-side. */
function cancelsAnInclude(pattern: string, includeTerms: readonly string[]): boolean {
  let re: RegExp;
  try {
    re = new RegExp(pattern, "i");
  } catch {
    return true; // an invalid pattern is never sent
  }
  return includeTerms.some((term) => re.test(term));
}

/**
 * Server-side exclude patterns: the hard excludes as phrase patterns, the
 * regex excludes as written, and the neutral leadership and internship lists
 * only when the policy asks for them.
 *
 * Trade-off: locally an exclusion matches the role head (qualifiers
 * stripped), while a provider matches the whole title, so a server-side
 * exclude can drop a title the local filter would keep. Any exclude that
 * matches an include term itself is left out, since it would cancel that
 * include at the source.
 */
export function excludePatternsFor(policy: FilterPolicy): string[] {
  const sourcing = sourcingOf(policy);
  const patterns = [
    ...policy.title.hardExclude.map(termToPattern),
    ...(policy.title.hardExcludeFullTitle ?? []).map(termToPattern),
    ...(policy.title.hardExcludePatterns ?? []),
    ...(sourcing.excludeLeadership ? LEADERSHIP_EXCLUDE_PATTERNS : []),
    ...(sourcing.excludeInternships ? INTERNSHIP_EXCLUDE_PATTERNS : []),
  ];
  const includeTerms = titleTermsFor(policy).map((t) => t.toLowerCase());
  return unique(patterns).filter((pattern) => !cancelsAnInclude(pattern, includeTerms));
}

/**
 * Countries and remote-only, from the location policy. Remote is a hard
 * requirement when no hybrid or on-site state is acceptable and the rest of
 * the US is ineligible: then nothing non-remote is bought.
 */
export function locationTargeting(policy: FilterPolicy): { countryCodes: string[]; remoteOnly: boolean } {
  const location = policy.location;
  const countryCodes = location.countryCodes?.length ? [...location.countryCodes] : ["US"];
  const anyOnsiteState = Object.values(location.hybridOrOnsiteStates ?? {}).some((value) => value !== "ineligible");
  const remoteOnly = !anyOnsiteState && location.otherUs === "ineligible";
  return { countryCodes, remoteOnly };
}

/** Keywords for boards that take one search keyword or match titles client-side. */
export function boardKeywords(policy: FilterPolicy): string[] {
  return titleTermsFor(policy);
}

/**
 * Workday search terms. Workday's `searchText` is full-text (title and body),
 * so each include term is one scoped search, unioned. Empty when the policy
 * names no titles; the adapter then reads the unscoped list.
 */
export function workdaySearchTerms(policy: FilterPolicy): string[] {
  return unique(titleTermsFor(policy).map((t) => t.toLowerCase())).slice(0, MAX_WORKDAY_SEARCH_TERMS);
}

/** Whether a query asks for anything at all; an untargeted paid query must never run. */
export function hasTitleTargeting(query: Pick<FeedQuery, "titles" | "titlePatterns">): boolean {
  return (query.titles?.length ?? 0) > 0 || (query.titlePatterns?.length ?? 0) > 0;
}

/** Drop keys whose value is undefined, so a cleared setting leaves the stored query. */
function compact(query: FeedQuery): FeedQuery {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(query)) if (value !== undefined) out[key] = value;
  return out as unknown as FeedQuery;
}

/**
 * Fields a managed row's regeneration owns. Everything else on the row
 * (credit budget, first-run age, hybrid signals, on-site backfill and the
 * like) is kept.
 */
const MANAGED_FIELDS = [
  "titles",
  "titlePatterns",
  "titleExclude",
  "titleExcludePatterns",
  "countryCodes",
  "remote",
  "remoteOnly",
  "minSalaryUsd",
  "industryIds",
  "industryDenyIds",
  "descriptionContainsAny",
  "pages",
] as const;

function stripManaged(current: Partial<FeedQuery>): Partial<FeedQuery> {
  const rest: Record<string, unknown> = { ...current };
  for (const field of MANAGED_FIELDS) delete rest[field];
  return rest as Partial<FeedQuery>;
}

/** The general TheirStack discovery pass: the title net, anywhere in the target countries. */
export function theirStackGeneralQuery(policy: FilterPolicy, current: Partial<FeedQuery> = {}): FeedQuery {
  const sourcing = sourcingOf(policy);
  const { countryCodes, remoteOnly } = locationTargeting(policy);
  return compact({
    ...stripManaged(current),
    managed: true,
    titles: titleTermsFor(policy),
    titlePatterns: titlePatternsFor(policy),
    titleExclude: [],
    titleExcludePatterns: excludePatternsFor(policy),
    countryCodes,
    remoteOnly,
    minSalaryUsd: sourcing.minSalaryUsd,
    industryDenyIds: sourcing.industryDenyIds.length ? [...sourcing.industryDenyIds] : undefined,
  });
}

/**
 * The watchlist-target TheirStack pass: the same title net at the watchlist
 * companies no board adapter can poll. Its company list is filled at fetch
 * time (`targetWatchlist`), and the industry deny-list does not apply (the
 * user chose these companies).
 */
export function theirStackWatchlistQuery(policy: FilterPolicy, current: Partial<FeedQuery> = {}): FeedQuery {
  const sourcing = sourcingOf(policy);
  const { countryCodes, remoteOnly } = locationTargeting(policy);
  return compact({
    ...stripManaged(current),
    managed: true,
    targetWatchlist: true,
    titles: titleTermsFor(policy),
    titlePatterns: titlePatternsFor(policy),
    titleExclude: [],
    titleExcludePatterns: excludePatternsFor(policy),
    countryCodes,
    remoteOnly,
    minSalaryUsd: sourcing.minSalaryUsd,
  });
}

/**
 * A free board's query: title keywords (each board uses them its own way:
 * one search keyword, an OR query, or a client-side title match), countries
 * and remote. Remote Rocketship's category pages come from
 * `sourcing.remoteRocketshipPages`.
 */
export function boardFeedQuery(kind: string, policy: FilterPolicy, current: Partial<FeedQuery> = {}): FeedQuery {
  const sourcing = sourcingOf(policy);
  const { countryCodes, remoteOnly } = locationTargeting(policy);
  return compact({
    ...stripManaged(current),
    managed: true,
    titles: boardKeywords(policy),
    countryCodes,
    remote: remoteOnly || undefined,
    pages: kind === "remoterocketship" ? [...(sourcing.remoteRocketshipPages ?? [])] : undefined,
  });
}

/**
 * The regenerated query for a managed row of `kind`, or null when the kind
 * has no managed shape (an unknown adapter is left alone).
 */
export function managedFeedQuery(kind: string, policy: FilterPolicy, current: Partial<FeedQuery> = {}): FeedQuery | null {
  if (kind === "theirstack") {
    return current.targetWatchlist
      ? theirStackWatchlistQuery(policy, current)
      : theirStackGeneralQuery(policy, current);
  }
  if (BOARD_FEED_KINDS.has(kind)) return boardFeedQuery(kind, policy, current);
  return null;
}
