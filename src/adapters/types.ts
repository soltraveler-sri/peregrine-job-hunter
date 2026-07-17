import type { CompanyRecord } from "@/db/schema";
import type { CanonicalJobPostingDraft, FilterPolicy, SeniorityPolicy } from "@/core/types";

/**
 * Adapter contracts (DESIGN.md §5) — the only provider-aware code in the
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
  fetchPostings(company: CompanyRecord, deadlineMs?: number): Promise<RawPosting[]>;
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
  /** Title keywords to INCLUDE, seeded from filterPolicy.title.include. */
  titles: string[];
  /**
   * Title keywords to EXCLUDE (near-misses + leadership we don't want to pay
   * to fetch). Providers that support it (TheirStack `job_title_not`) push this
   * server-side so poor-fit titles never cost a credit. Optional.
   */
  titleExclude?: string[];
  /** ISO-3166 alpha-2 country codes, e.g. ["US"]. */
  countryCodes?: string[];
  remote?: boolean;
  /** Safety bound for the first run (cursor === null). */
  maxAgeDays?: number;

  // ── Fit filters below are TheirStack-specific and OPTIONAL. Feeds that
  //    don't support them (Jobicy/hiring.cafe) simply ignore them. They exist
  //    so credits are only ever spent on jobs that fit BY CONSTRUCTION. ──────

  /**
   * LinkedIn industry V2 IDs to require (the "tech company" gate; TheirStack
   * `industry_id_or`). e.g. [4 Software Dev, 5 IT Services, 6 Tech/Info/Internet].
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
   * fetches ALL matching-title roles at these companies — every workplace type,
   * no industry gate — for the watchlist-target pass (user-chosen employers
   * we can't board-poll, where onsite is acceptable). Usually populated at fetch
   * time from `targetWatchlist`.
   */
  companyNames?: string[];
  /**
   * Orchestrator flag: before fetching, populate `companyNames` from the current
   * watchlist companies we can't board-poll (status resolve_failed), keeping the
   * targeted list live without a static config to maintain.
   */
  targetWatchlist?: boolean;
  /**
   * Seniority split (TheirStack-only). When on
   * (the DEFAULT — omitted means true, so existing DB query rows pick it up
   * without migration), the general discovery passes exclude senior/lead titles
   * server-side (no credit spent on them) and a dedicated pass fetches senior
   * PM titles ONLY at companies at/under `seniorSmallCoMaxEmployees` — the
   * configured small-company carve-out.
   * Set false to disable the senior pass (general passes still exclude senior).
   */
  seniorSmallCo?: boolean;
  /** Employee-count ceiling for the senior small-company pass. */
  seniorSmallCoMaxEmployees?: number;
}

/** Policies loaded once by the feed orchestrator and shared with each fetch. */
export interface FeedFetchContext {
  filterPolicy: FilterPolicy;
  seniorityPolicy: SeniorityPolicy;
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
