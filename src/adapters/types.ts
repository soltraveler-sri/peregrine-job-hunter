import type { CompanyRecord } from "@/db/schema";
import type { CanonicalJobPostingDraft, FilterPolicy, SeniorityPolicy } from "@/core/types";

/**
 * Adapter contracts (docs/history/DESIGN.md §5) — the only provider-aware code in the
 * system. The pipeline, schema, rules engine, enrichment, routing,
 * notifications, and UI never reference a specific ATS.
 */

export type AtsType =
  | "greenhouse"
  | "lever"
  | "ashby"
  | "breezy"
  | "smartrecruiters"
  | "workday";

/**
 * A single posting as fetched from a source, before normalization. Adapters
 * know their own payload shape and must validate it internally (Zod), never
 * cast — so the shared type is deliberately opaque.
 */
export type RawPosting = unknown;

export interface DetectResult {
  atsType: AtsType;
  atsSlug: string;
  /** How sure detection is: direct URL match > page inspection > slug probe. */
  confidence: "high" | "medium" | "low";
  /** Which strategy resolved it, e.g. "direct_url" | "page_inspection" | "slug_probe". */
  method: string;
}

/**
 * What the pipeline already knows, for adapters that fetch descriptions
 * lazily (Workday, SmartRecruiters). Adapters that return bodies in the list
 * ignore it.
 */
export interface FetchHints {
  /**
   * Scoped search terms for boards that search rather than list (Workday),
   * derived from the filter policy (core/targeting.ts). Absent or empty: the
   * adapter reads the unscoped list.
   */
  searchTerms?: string[];
  /** Whether a title could pass the title filter; only those need a body. */
  wantsDetail?: (title: string) => boolean;
  /**
   * Apply URLs already stored, mapped to whether their stored row has a body
   * and when it was first seen. A stored row with a body is never re-fetched;
   * stored rows without one are fetched first, oldest first (the carry-over).
   */
  stored?: Map<string, { hasDescription: boolean; firstSeenAt: number }>;
}

export interface BoardAdapter {
  /** Adapter id, e.g. "greenhouse". Doubles as CanonicalJobPosting.source. */
  id: AtsType;
  /** Can this adapter serve this company? Null when it cannot. */
  detect(careersUrl: string): Promise<DetectResult | null>;
  /**
   * Fetch this company's postings. `deadlineMs` (absolute epoch ms, optional)
   * is the poll's wall-clock budget: a heavy, multi-request adapter (Workday)
   * checks it between requests and yields — throwing PollBudgetExceededError if
   * it cannot return a COMPLETE list in time (a partial list is unsafe for
   * closed-job detection), or trimming best-effort extras — so a single board
   * can't run the function past its 300s limit. Light single-request adapters
   * ignore it.
   */
  fetchPostings(company: CompanyRecord, deadlineMs?: number, hints?: FetchHints): Promise<RawPosting[]>;
  /**
   * Structured-field mapping only — no workplace guessing from free text
   * (that is core normalization's job, §6).
   */
  normalize(raw: RawPosting, company: CompanyRecord): CanonicalJobPostingDraft;
}

// ---------------------------------------------------------------------------
// FeedAdapter — Layer 2 (DESIGN-V2 §4.1, supersedes the v1 sketch)
//
// This contract is defined now (V2-1) and implemented later (V2-2 TheirStack,
// V2-5 hiring.cafe). It differs from board adapters in one load-bearing way:
// a feed posting has no `companyRef` (companies.id) because the employer is
// not on the watchlist yet. Feed normalization therefore returns the draft
// MINUS companyRef, plus a company identity object; the orchestrator resolves
// or creates the company row, stamps companyRef, then fingerprints (so
// cross-source dedup against watchlist jobs collides naturally — §5.2).
// ---------------------------------------------------------------------------

/** Employer identity as the feed reports it — the discovery seed (§5.2). */
export interface FeedCompanyIdentity {
  /** Employer display name as the feed gives it. */
  name: string;
  /** Domain/url if provided — aids dedup and later watchlist promotion. */
  website?: string;
  /** Set only when the feed exposes the underlying source board. */
  atsHint?: { atsType: AtsType; atsSlug: string };
}

/**
 * One normalized feed posting: the canonical draft without companyRef (the
 * orchestrator stamps it after company resolution) plus the employer
 * identity used to resolve/create that company row.
 */
export interface FeedPosting {
  draft: Omit<CanonicalJobPostingDraft, "companyRef">;
  company: FeedCompanyIdentity;
}

/** Adapter-private pagination/high-water state, persisted on feed_sources.cursor (jsonb). */
export type FeedCursor = Record<string, unknown>;

export interface FeedQuery {
  /**
   * Built from the filter policy by core/targeting.ts and regenerated when
   * the policy changes. False or absent: a hand-edited row, left alone.
   */
  managed?: boolean;
  /** Title keywords to INCLUDE, derived from filterPolicy.title.include. */
  titles: string[];
  /**
   * Title keywords to EXCLUDE (titles not worth paying to fetch). Providers that support it (TheirStack `job_title_not`) push this
   * server-side so poor-fit titles never cost a credit. Optional.
   */
  titleExclude?: string[];
  /** ISO-3166 alpha-2 country codes, e.g. ["US"]. */
  countryCodes?: string[];
  remote?: boolean;
  /** Safety bound for the first run (cursor === null). */
  maxAgeDays?: number;
  /**
   * Board page paths to poll, for adapters that read fixed category pages
   * rather than a search parameter (Remote Rocketship). Without any, such an
   * adapter fetches nothing.
   */
  pages?: string[];

  // ── Fit filters below are TheirStack-specific and OPTIONAL. Feeds that
  //    don't support them (Jobicy/hiring.cafe) simply ignore them. They exist
  //    so credits are only ever spent on jobs that fit BY CONSTRUCTION. ──────

  /**
   * LinkedIn industry IDs to require (an industry allow-list; TheirStack
   * `industry_id_or`). Hand-edited rows only; managed rows use the deny-list.
   */
  industryIds?: number[];
  /** Seniority levels to include (TheirStack `job_seniority_or`); optional secondary gate. */
  seniorities?: string[];
  /**
   * Description substrings that signal a hybrid/flexible arrangement — used to
   * (a) surface true-hybrid roles and (b) rescue onsite-LABELED postings whose
   * body actually describes hybrid work, without paying for pure-onsite ones.
   */
  hybridSignals?: string[];
  /** Per-cycle credit budget: max jobs fetched across all passes (1 credit/job). */
  creditBudget?: number;
  /**
   * When true, spend leftover budget on a pure-onsite backfill pass — but ONLY
   * after the remote and hybrid pools for this window are exhausted. Off keeps
   * spend strictly on remote + hybrid.
   */
  onsiteBackfill?: boolean;
  /**
   * Company names to target (TheirStack `company_name_or`). When set, the adapter
   * fetches matching-title roles at these companies, with no industry gate,
   * for the watchlist-target pass (user-chosen employers no board adapter can
   * poll). Usually populated at fetch time from `targetWatchlist`.
   */
  companyNames?: string[];
  /**
   * Orchestrator flag: before fetching, populate `companyNames` from the current
   * watchlist companies we can't board-poll (status resolve_failed), keeping the
   * targeted list live without a static config to maintain.
   */
  targetWatchlist?: boolean;
  /**
   * Seniority split (TheirStack-only). Omitted means the seniority policy's
   * `smallCompanyCarveOut`. When on and the filter policy names seniority
   * terms (`title.softExclude`), the general passes exclude those titles
   * server-side and a dedicated pass buys them ONLY at companies at or under
   * `seniorSmallCoMaxEmployees`. Off: no seniority split at all.
   */
  seniorSmallCo?: boolean;
  /** Employee-count ceiling for the senior small-company pass. */
  seniorSmallCoMaxEmployees?: number;

  // ── TheirStack-only, all optional. ───────────────────────────────────────

  /**
   * Title PATTERNS to include (TheirStack `job_title_pattern_or`): regular
   * expressions matched as written, case-insensitive. `titles` is matched by
   * TheirStack as a bag of words in any order ("data scientist" also returns
   * "Scientist, Clinical Data Operations"), which buys rows the local phrase
   * filter then drops. When set, these replace `titles` in the request.
   */
  titlePatterns?: string[];
  /** Title patterns to exclude (TheirStack `job_title_pattern_not`), alongside `titleExclude`. */
  titleExcludePatterns?: string[];
  /**
   * Industries never bought (TheirStack `industry_id_not`). Note the filter
   * also drops employers with no industry on record. Ignored when
   * `industryIds` is set.
   */
  industryDenyIds?: number[];
  /**
   * Body phrases, any of which must appear (TheirStack
   * `job_description_contains_or`). Used with `remoteOnly`, where the hybrid
   * tier that otherwise owns this parameter does not run.
   */
  descriptionContainsAny?: string[];
  /** Smallest employer bought (TheirStack `min_employee_count`). */
  minEmployeeCount?: number;
  /** Only postings that state pay at or above this, annualised (TheirStack `min_salary_usd`). */
  minSalaryUsd?: number;
  /**
   * Remote is a hard requirement: fetch the remote tier only. No hybrid tier,
   * no on-site backfill, and a watchlist-target pass asks for remote postings
   * only.
   */
  remoteOnly?: boolean;
}

/** Policies loaded once by the feed orchestrator and shared with each fetch. */
export interface FeedFetchContext {
  filterPolicy: FilterPolicy;
  seniorityPolicy: SeniorityPolicy;
  /**
   * Employer domains on the blocklist. Pushed into the query so a blocked employer's posting is never
   * returned, and so never billed.
   */
  blockedDomains?: string[];
}

export interface FeedAdapter {
  /** Adapter id, e.g. "theirstack", "hiringcafe". Becomes CanonicalJobPosting.source. */
  id: string;
  /**
   * Config readiness (optional; defaults to ready). A provider needing an API
   * key returns false when it is absent, so the orchestrator SOFT-skips the
   * source (no call, no error, no failure counter) instead of treating a
   * missing key as a transient failure. This is how a key-less feed "degrades
   * cleanly, disabled" (DESIGN-V2 §8).
   */
  ready?(): boolean;
  /**
   * One fetch per due cycle. `cursor` is adapter-defined (last-seen
   * timestamp/id), persisted on feed_sources and returned (advanced) for the
   * next cycle. Validate the payload internally (Zod), never cast.
   */
  fetchNew(
    query: FeedQuery,
    cursor: FeedCursor | null,
    context?: FeedFetchContext,
  ): Promise<{ postings: RawPosting[]; nextCursor: FeedCursor }>;
  /** Zod-validate the raw payload internally, never cast. */
  normalize(raw: RawPosting): FeedPosting;
}
