import { z } from "zod";
import { getEnv, requireEnv } from "@/env";
import {
  DEFAULT_FILTER_POLICY,
  DEFAULT_SENIORITY_POLICY,
  type FilterPolicy,
} from "@/core/types";
import { hasTitleTargeting, termToPattern } from "@/core/targeting";
import { USER_AGENT, AdapterHttpError } from "./http";
import type {
  FeedAdapter,
  FeedCursor,
  FeedFetchContext,
  FeedPosting,
  FeedQuery,
  RawPosting,
} from "./types";

/**
 * TheirStack FeedAdapter (DESIGN-V2 §8) — the reference Layer-2 feed.
 *
 * ✅ VERIFIED against a live capture (2026-07-06, fixtures/theirstack/search.json).
 * Every field name below was confirmed against a real /v1/jobs/search response:
 * `job_title`, `url` (direct ATS/company URL), `final_url`, `source_url`,
 * `date_posted`, `location`, `country_code`, `remote`, `hybrid`, `company`,
 * `company_object.{name,domain}`. When the API shape changes, re-capture with
 * `npm run capture:theirstack` — the live response still wins.
 *
 * The adapter degrades cleanly without a key: `ready()` returns false, so the
 * orchestrator soft-skips the source (no call, no cost, no error).
 *
 * Behavior (§8):
 *   POST https://api.theirstack.com/v1/jobs/search  (Bearer auth)
 *   body: title keywords, country, posted-age, pagination, recency order, and
 *   `blur_company_data: false` — REQUIRED so responses carry the real company
 *   name/domain and the DIRECT ATS job URL (blurred results would hide both,
 *   breaking dedup + discovery). We fingerprint on that direct URL so a posting
 *   for a watchlist company collides with the board-polled row (zero new rows).
 *   The full aggregator payload is kept verbatim in `raw`.
 */

export const THEIRSTACK_SEARCH_URL = "https://api.theirstack.com/v1/jobs/search";
const FETCH_TIMEOUT_MS = 12_000;
const DEFAULT_FIRST_RUN_MAX_AGE_DAYS = 2;
/**
 * Posted-age bound sent alongside `discovered_at_gte` on incremental runs.
 * TheirStack requires at least one "mandatory" filter (a posted_* or company
 * filter) on every search — `discovered_at_gte` alone 422s — so we pair it with
 * a generous posted-age window. `discovered_at_gte` does the real incremental
 * work; this just satisfies the rule and bounds ancient re-discoveries.
 */
const INCREMENTAL_POSTED_MAX_AGE_DAYS = 30;
/** Per-cycle credit budget (1 credit per job returned) when the query omits one. */
const DEFAULT_CREDIT_BUDGET = 20;

/**
 * Seniority split: an optional carve-out that buys senior titles only at
 * genuinely small companies. It runs only when the filter policy names
 * seniority terms (`title.softExclude`) and the split is on (the query's
 * `seniorSmallCo`, else the seniority policy's `smallCompanyCarveOut`):
 *
 *  - GENERAL passes exclude the seniority terms server-side (`job_title_not`
 *    is substring-matched by TheirStack, so "sr " needs its trailing space to
 *    avoid tripping on words containing "sr").
 *  - A dedicated SENIOR SMALL-CO pass buys ONLY titles that carry a seniority
 *    term AND match the include patterns, at companies at or under the
 *    employee ceiling (server-side `max_employee_count`). Its patterns require
 *    a term the general passes exclude, so the two are disjoint by
 *    construction and no job is charged twice.
 *
 * With no seniority terms there is no split: senior titles are bought like
 * any other and the scoring step weighs seniority.
 */
export function deriveSeniorTitleExclude(policy: FilterPolicy): string[] {
  const terms = policy.title.softExclude.flatMap((term) =>
    term.toLowerCase() === "sr." ? [term, "sr "] : [term],
  );
  return [...new Set(terms)];
}

/**
 * Patterns for the senior small-company pass: a seniority term followed,
 * anywhere later in the title, by one of the include patterns.
 */
export function deriveSeniorSmallCoPatterns(policy: FilterPolicy, includePatterns: readonly string[]): string[] {
  const markers = [...new Set(policy.title.softExclude.map((term) => termToPattern(term.replace(/\.$/, ""))))];
  if (markers.length === 0 || includePatterns.length === 0) return [];
  return [`(?:${markers.join("|")}).*(?:${includePatterns.join("|")})`];
}

export const DEFAULT_SENIOR_SMALL_CO_MAX_EMPLOYEES =
  DEFAULT_SENIORITY_POLICY.smallCompanyMaxEmployees;
/** TheirStack accepts a bounded exclusion list; the blocklist is far shorter than this. */
const MAX_BLOCKED_DOMAINS = 200;

/** Description phrases that signal hybrid/flex work (the hybrid tier and on-site rescue). */
const DEFAULT_HYBRID_SIGNALS = [
  "hybrid",
  "days per week",
  "days a week",
  "days in office",
  "days in the office",
  "days on-site",
  "days onsite",
  "remote-friendly",
  "remote friendly",
];

// ── Tolerant payload schemas — every field nullish/loose so an unexpected
//    shape degrades to a skipped posting, never a thrown batch. ──────────────
const companyObjectSchema = z
  .object({
    name: z.string().nullish(),
    domain: z.string().nullish(),
    url: z.string().nullish(),
  })
  .loose();

const theirstackJobSchema = z
  .object({
    id: z.union([z.string(), z.number()]).nullish(),
    job_title: z.string().nullish(),
    // The direct source/ATS job URL is preferred for the fingerprint; `url`
    // is TheirStack's documented job link. Accept common alternates too.
    url: z.string().nullish(),
    final_url: z.string().nullish(),
    source_url: z.string().nullish(),
    apply_url: z.string().nullish(),
    description: z.string().nullish(),
    location: z.string().nullish(),
    country_code: z.string().nullish(),
    remote: z.boolean().nullish(),
    hybrid: z.boolean().nullish(),
    date_posted: z.string().nullish(),
    // TheirStack's own discovery timestamp (second precision) — the credit-safe
    // incremental cursor (day-granular date_posted would re-charge each cycle).
    discovered_at: z.string().nullish(),
    company: z.string().nullish(),
    company_object: companyObjectSchema.nullish(),
    // Pay as posted, in its own period. The annualised fields multiply an
    // hourly rate by 2,080, so they are not used.
    min_salary: z.union([z.number(), z.string()]).nullish(),
    max_salary: z.union([z.number(), z.string()]).nullish(),
    salary_period: z.string().nullish(),
    salary_currency: z.string().nullish(),
  })
  .loose();

const COMP_PERIODS = new Set(["hour", "day", "week", "month", "year"]);

/** The posted pay as canonical comp fields. Empty when it is absent, zero, or in a period we do not model. */
export function postedComp(job: {
  min_salary?: number | string | null;
  max_salary?: number | string | null;
  salary_period?: string | null;
  salary_currency?: string | null;
}): { compMin?: number; compMax?: number; compCurrency?: string; compPeriod?: "hour" | "day" | "week" | "month" | "year" } {
  const period = (job.salary_period ?? "").toLowerCase();
  if (!COMP_PERIODS.has(period)) return {};
  const num = (v: number | string | null | undefined) => {
    const n = typeof v === "string" ? Number(v) : v;
    return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.round(n) : undefined;
  };
  const min = num(job.min_salary);
  const max = num(job.max_salary);
  if (min === undefined && max === undefined) return {};
  return {
    ...(min !== undefined ? { compMin: min } : {}),
    ...(max !== undefined ? { compMax: max } : {}),
    ...(job.salary_currency ? { compCurrency: job.salary_currency.toUpperCase() } : {}),
    compPeriod: period as "hour" | "day" | "week" | "month" | "year",
  };
}

const searchResponseSchema = z
  .object({
    // TheirStack documents `data`; accept `results`/`jobs` defensively.
    data: z.array(z.unknown()).nullish(),
    results: z.array(z.unknown()).nullish(),
    jobs: z.array(z.unknown()).nullish(),
  })
  .loose();

/**
 * Per-workplace-tier incremental position. Each tier (remote / hybrid / onsite)
 * advances through `discovered_at` independently, so a budget cap on the remote
 * pass can never skip — or re-charge for — a hybrid/onsite job.
 */
interface TierCursor {
  /**
   * High-water `discovered_at` (second precision) for this tier. Only postings
   * discovered at/after this are wanted — the credit-safe incremental mark
   * (day-granular `date_posted` would re-charge the whole current day/cycle).
   */
  after: string;
  /**
   * The job ids sitting EXACTLY at `after`. The cursor is `>=` (inclusive — so
   * a same-second burst is never missed), so without this those already-seen
   * ids would be re-returned and re-charged next cycle. Passed as `job_id_not`
   * → TheirStack drops them server-side (never fetched, never charged). Bounded
   * to the boundary second, so the list stays tiny.
   */
  boundaryIds: Array<string | number>;
}

interface TheirStackCursor extends FeedCursor {
  tiers?: Record<string, TierCursor>;
  // Legacy single-cursor fields (pre-per-tier) — migrated on read, then dropped.
  discoveredAtAfter?: string;
  boundaryIds?: Array<string | number>;
}

/** Defensive cap on the boundary-exclusion list (a pathological same-second burst). */
const MAX_BOUNDARY_IDS = 200;

/** The posting's TheirStack id in its ORIGINAL form (job_id_not matches on it). */
function rawIdValue(raw: RawPosting): string | number | null {
  const id = (raw as { id?: unknown })?.id;
  if (id === null || id === undefined) return null;
  return typeof id === "number" ? id : String(id);
}

/**
 * A posting's discovered_at truncated to SECOND precision (YYYY-MM-DDTHH:MM:SSZ).
 * TheirStack's `discovered_at_gte` rejects sub-second timestamps (422), and the
 * cursor + job_id_not boundary exclusion is defined per-second, so this is the
 * canonical form for both the high-water mark and boundary grouping.
 */
function discoveredSecond(raw: RawPosting): string | undefined {
  const value = (raw as { discovered_at?: string })?.discovered_at;
  if (!value) return undefined;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return undefined;
  return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function toIsoOffset(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return undefined;
  return parsed.toISOString();
}

/**
 * TheirStack's `date_posted` is usually a bare calendar date ("2026-08-31"),
 * which `new Date()` parses as that day's midnight UTC. The clock time of the
 * posting is simply not in the payload. Flagging the precision lets the
 * freshness gate stop charging up to a full day of phantom age: measured from
 * midnight, a posting first captured on the following UTC day would read as
 * too old for an instant alert purely because of the missing clock time.
 */
export function postedPrecision(value: string | null | undefined): "day" | "exact" | undefined {
  if (!value) return undefined;
  return /^\d{4}-\d{2}-\d{2}$/.test(value.trim()) ? "day" : "exact";
}

/** Prefer the most ATS-like direct URL; fall back through documented alternates. */
function pickApplyUrl(job: z.infer<typeof theirstackJobSchema>): string | null {
  for (const candidate of [job.url, job.final_url, job.source_url, job.apply_url]) {
    if (candidate && /^https?:\/\//i.test(candidate)) return candidate;
  }
  return null;
}

/** One search page. Module-level so fetchNew can run several prioritized passes. */
async function searchPage(
  apiKey: string,
  body: Record<string, unknown>,
): Promise<RawPosting[]> {
  let response: Response;
  try {
    response = await fetch(THEIRSTACK_SEARCH_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": USER_AGENT,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    throw new AdapterHttpError(
      `theirstack fetch failed: ${error instanceof Error ? error.message : String(error)}`,
      undefined,
      THEIRSTACK_SEARCH_URL,
    );
  }
  if (!response.ok) {
    throw new AdapterHttpError(
      `theirstack HTTP ${response.status}`,
      response.status,
      THEIRSTACK_SEARCH_URL,
    );
  }
  const parsed = searchResponseSchema.parse(await response.json());
  return parsed.data ?? parsed.results ?? parsed.jobs ?? [];
}

export const theirstackAdapter: FeedAdapter = {
  id: "theirstack",

  ready(): boolean {
    return Boolean(getEnv().THEIRSTACK_API_KEY);
  },

  async fetchNew(
    query: FeedQuery,
    cursor: FeedCursor | null,
    context?: FeedFetchContext,
  ): Promise<{ postings: RawPosting[]; nextCursor: FeedCursor }> {
    const apiKey = requireEnv("THEIRSTACK_API_KEY");
    const prior = (cursor as TheirStackCursor | null) ?? null;
    // An untargeted paid query would buy the whole firehose: never run one.
    if (!hasTitleTargeting(query)) return { postings: [], nextCursor: prior ?? {} };
    const filterPolicy = context?.filterPolicy ?? DEFAULT_FILTER_POLICY;
    const seniorityPolicy = context?.seniorityPolicy ?? DEFAULT_SENIORITY_POLICY;
    const seniorTitleExclude = deriveSeniorTitleExclude(filterPolicy);
    const includePatterns = query.titlePatterns?.length ? query.titlePatterns : (query.titles ?? []).map(termToPattern);
    const seniorPatterns = deriveSeniorSmallCoPatterns(filterPolicy, includePatterns);
    const seniorSplit =
      seniorPatterns.length > 0 && (query.seniorSmallCo ?? seniorityPolicy.smallCompanyCarveOut);

    // Every job returned costs 1 credit, so all fit lives in `base` — pushed
    // server-side so we never pay for a poor-fit posting. Ascending discovered_at
    // so a budget cap DEFERS the freshest to next cycle (resume from where we
    // stopped) rather than skipping — nothing is ever missed.
    //
    // Two shapes:
    //  - TARGETED (query.companyNames): named watchlist companies no board
    //    adapter can poll; every workplace type unless remote is required, no
    //    industry filter (the user chose them). A single pass covers these.
    //  - GENERAL: the optional industry filter + a remote → hybrid → (opt-in)
    //    onsite priority sweep (remote only when remote is a hard requirement).
    const targeted = Boolean(query.companyNames?.length);
    const base: Record<string, unknown> = {
      order_by: [{ field: "discovered_at", desc: false }],
      job_title_or: query.titles,
      job_country_code_or: query.countryCodes ?? ["US"],
      blur_company_data: false, // unblurred → real company + direct ATS URL
    };
    if (query.titleExclude?.length) base.job_title_not = query.titleExclude;
    // Phrase-accurate title matching, and the fit that would otherwise be
    // applied after the purchase pushed into the query.
    if (query.titlePatterns?.length) {
      delete base.job_title_or;
      base.job_title_pattern_or = query.titlePatterns;
    }
    if (query.titleExcludePatterns?.length) base.job_title_pattern_not = query.titleExcludePatterns;
    if (query.remoteOnly && query.descriptionContainsAny?.length)
      base.job_description_contains_or = query.descriptionContainsAny;
    if (query.minEmployeeCount) base.min_employee_count = query.minEmployeeCount;
    if (query.minSalaryUsd) base.min_salary_usd = query.minSalaryUsd;
    if (context?.blockedDomains?.length) base.company_domain_not = context.blockedDomains.slice(0, MAX_BLOCKED_DOMAINS);
    if (targeted) {
      base.company_name_or = query.companyNames;
    } else {
      if (query.industryIds?.length) base.industry_id_or = query.industryIds;
      else if (query.industryDenyIds?.length) base.industry_id_not = query.industryDenyIds;
      if (query.seniorities?.length) base.job_seniority_or = query.seniorities;
      // Seniority split (see deriveSeniorTitleExclude above): when it is on,
      // general discovery passes never pay for senior titles; the dedicated
      // small-co pass below buys them. Targeted watchlist passes are exempt:
      // those companies are user-chosen.
      if (seniorSplit) base.job_title_not = [...new Set([...(query.titleExclude ?? []), ...seniorTitleExclude])];
    }

    const signals = query.hybridSignals?.length ? query.hybridSignals : DEFAULT_HYBRID_SIGNALS;
    const baselineMaxAge = query.maxAgeDays ?? DEFAULT_FIRST_RUN_MAX_AGE_DAYS;
    let budget = Math.max(1, query.creditBudget ?? DEFAULT_CREDIT_BUDGET);

    // Per-tier cursors (migrate a legacy single cursor onto every tier once).
    const priorTiers: Record<string, TierCursor> = { ...(prior?.tiers ?? {}) };
    if (!prior?.tiers && prior?.discoveredAtAfter) {
      const legacy: TierCursor = {
        after: prior.discoveredAtAfter,
        boundaryIds: prior.boundaryIds ?? [],
      };
      for (const k of ["remote", "hybrid", "onsite"]) priorTiers[k] ??= legacy;
    }
    const nextTiers: Record<string, TierCursor> = { ...priorTiers };

    const collected: RawPosting[] = [];
    const seenIds = new Set<string>();

    // One workplace tier, on its OWN cursor. Passes are disjoint (remote true /
    // remote:false+desc-has-signal / remote:false+desc-lacks-signal) so no job is
    // double-charged, and each tier resumes independently under a budget cap.
    const runTier = async (
      tierKey: string,
      extra: Record<string, unknown>,
    ): Promise<{ count: number; ask: number }> => {
      if (budget <= 0) return { count: 0, ask: 0 };
      const ask = budget;
      const tc = priorTiers[tierKey];
      const body: Record<string, unknown> = { ...base, ...extra, page: 0, limit: ask };
      if (tc?.after) {
        body.discovered_at_gte = tc.after;
        // TheirStack requires a mandatory posted_*/company filter on every call;
        // pair the precise discovered cursor with a generous posted-age bound.
        body.posted_at_max_age_days = INCREMENTAL_POSTED_MAX_AGE_DAYS;
        // Drop already-seen boundary ids server-side → never fetched, never charged.
        if (tc.boundaryIds.length) body.job_id_not = tc.boundaryIds;
      } else {
        body.posted_at_max_age_days = baselineMaxAge; // first run for this tier
      }

      const page = await searchPage(apiKey, body);
      for (const raw of page) {
        const idv = rawIdValue(raw);
        const key = idv === null ? "" : String(idv);
        if (key && seenIds.has(key)) continue;
        if (key) seenIds.add(key);
        collected.push(raw);
      }
      budget -= page.length; // 1 credit per returned row

      // Advance THIS tier to the newest discovered_at we fetched (second
      // precision), and record every id in that boundary second for next
      // cycle's job_id_not exclusion (inclusive `>=` would otherwise re-charge).
      if (page.length > 0) {
        let hw: string | undefined;
        for (const raw of page) {
          const d = discoveredSecond(raw);
          if (d && (!hw || d > hw)) hw = d;
        }
        if (hw) {
          const bIds: Array<string | number> = [];
          for (const raw of page) {
            if (discoveredSecond(raw) === hw) {
              const idv = rawIdValue(raw);
              if (idv !== null) bIds.push(idv);
            }
          }
          nextTiers[tierKey] = { after: hw, boundaryIds: bIds.slice(0, MAX_BOUNDARY_IDS) };
        }
      }
      return { count: page.length, ask };
    };

    if (targeted) {
      // Single pass over the named companies: every workplace type at once,
      // or remote postings only when remote is a hard requirement.
      await runTier("all", query.remoteOnly ? { remote: true } : {});
      return { postings: collected, nextCursor: { tiers: nextTiers } };
    }

    // Priority order: remote → hybrid → senior small-co → (opt-in) onsite,
    // spending one shared per-cycle budget, so sub-senior discovery always
    // outranks the senior carve-out for credits. "Drained" = returned fewer
    // than asked (window exhausted). Remote as a hard requirement: nothing
    // non-remote is bought.
    const remote = await runTier("remote", { remote: true });
    const hybrid = query.remoteOnly
      ? { count: 0, ask: 0 }
      : await runTier("hybrid", { remote: false, job_description_contains_or: signals });

    // Senior small-co carve-out. Isolated in try/catch: a failure here (e.g.
    // an API change around max_employee_count) must not throw away the general
    // tiers' cursor advances, which would re-charge their jobs next cycle.
    if (seniorSplit) {
      const seniorExtra: Record<string, unknown> = {
        // `undefined` clears the base key; JSON.stringify drops it.
        job_title_or: undefined,
        job_title_pattern_or: seniorPatterns,
        // The general seniority exclusions must NOT apply here; the query's
        // own excludes still do.
        job_title_not: query.titleExclude?.length ? query.titleExclude : undefined,
        max_employee_count:
          query.seniorSmallCoMaxEmployees ?? seniorityPolicy.smallCompanyMaxEmployees,
      };
      try {
        await runTier("senior_remote", { ...seniorExtra, remote: true });
        if (!query.remoteOnly) {
          await runTier("senior_hybrid", {
            ...seniorExtra,
            remote: false,
            job_description_contains_or: signals,
          });
        }
      } catch (error) {
        console.error(
          `theirstack senior small-co pass failed (non-fatal): ${
            error instanceof Error ? error.message : error
          }`,
        );
      }
    }

    if (
      !query.remoteOnly &&
      query.onsiteBackfill &&
      remote.count < remote.ask &&
      hybrid.count < hybrid.ask &&
      budget > 0
    ) {
      await runTier("onsite", { remote: false, job_description_contains_not: signals });
    }

    return { postings: collected, nextCursor: { tiers: nextTiers } };
  },

  normalize(raw: RawPosting): FeedPosting {
    const job = theirstackJobSchema.parse(raw);
    if (!job.job_title) throw new Error("theirstack posting missing job_title");

    const applyUrl = pickApplyUrl(job);
    if (!applyUrl) throw new Error("theirstack posting has no usable URL");

    const locations: string[] = [];
    if (job.location) locations.push(job.location.trim());
    if (job.country_code && !locations.some((l) => l.includes(job.country_code!))) {
      locations.push(job.country_code);
    }
    if (locations.length === 0 && job.remote) locations.push("Remote");

    const domain = job.company_object?.domain ?? undefined;
    return {
      draft: {
        source: "theirstack",
        title: job.job_title.trim(),
        locations,
        workplaceType: job.remote ? "remote" : job.hybrid ? "hybrid" : "unknown",
        employmentType: "unknown",
        descriptionHtml: job.description ?? "",
        ...postedComp(job),
        applyUrl, // direct ATS URL when present → watchlist dedup collides
        postedAt: toIsoOffset(job.date_posted),
        postedAtPrecision: postedPrecision(job.date_posted),
        raw, // full aggregator payload, incl. the aggregator's own URL
      },
      company: {
        name: job.company_object?.name ?? job.company ?? "(unknown)",
        website: job.company_object?.url ?? (domain ? `https://${domain}` : undefined),
        // atsHint left undefined: TheirStack doesn't reliably expose the source
        // board as structured fields. Company resolution falls back to
        // name-match / create-discovered; dedup still works via the ATS URL.
      },
    };
  },
};

// ---------------------------------------------------------------------------
// Counting
// ---------------------------------------------------------------------------

/**
 * How many postings a search would return, without fetching them. TheirStack
 * bills one credit per returned row and requires `limit >= 1`, so the count
 * is asked in blurred preview mode, which its docs say consumes no credits
 * (a deprecated mode). If a blurred request fails or carries no total, one
 * unblurred row is asked for instead, which costs one credit and says so.
 */
export async function countTheirStackJobs(
  apiKey: string,
  body: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
): Promise<{ total: number; credits: number } | null> {
  const ask = async (blur: boolean): Promise<number | null> => {
    const res = await fetchImpl(THEIRSTACK_SEARCH_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": USER_AGENT,
      },
      body: JSON.stringify({ ...body, page: 0, limit: 1, include_total_results: true, blur_company_data: blur }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS * 2),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { metadata?: { total_results?: unknown } };
    const total = json.metadata?.total_results;
    return typeof total === "number" ? total : null;
  };
  try {
    const blurred = await ask(true);
    if (blurred !== null) return { total: blurred, credits: 0 };
    const plain = await ask(false);
    return plain === null ? null : { total: plain, credits: 1 };
  } catch {
    return null;
  }
}
