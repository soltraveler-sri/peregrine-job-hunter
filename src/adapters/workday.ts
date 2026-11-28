import { z } from "zod";
import type { CompanyRecord } from "@/db/schema";
import type { CanonicalJobPostingDraft, EmploymentType, WorkplaceType } from "@/core/types";
import type { BoardAdapter, DetectResult, FetchHints, RawPosting } from "./types";
import { fetchJson, PollBudgetExceededError, USER_AGENT } from "./http";
import { planDetailFetches } from "./detail-plan";

/**
 * Workday BoardAdapter (DESIGN-V2 §8) — the heaviest adapter: paginated CXS API
 * plus a per-posting detail call.
 *
 * Verified live (etsy, turo, zendesk, paypal; 2026-06-13):
 *   POST {host}/wday/cxs/{tenant}/{site}/jobs  {limit, offset, searchText, appliedFacets}
 *     → { total, jobPostings: [{ title, externalPath, locationsText, postedOn, remoteType?, ... }] }
 *   GET  {host}/wday/cxs/{tenant}/{site}{externalPath}
 *     → { jobPostingInfo: { jobDescription (HTML), startDate (ISO), timeType, externalUrl, ... } }
 *
 * Design choices (documented per the issue):
 *  - SCOPED fetch via `searchText`, one search per term the filter policy's
 *    title net names (FetchHints.searchTerms, from core/targeting.ts):
 *    Workday tenants are large (100s–1000s of reqs); scoping keeps it to a
 *    few pages. Closed detection stays accurate for the scoped subset — jobs
 *    outside it are never ingested, so they can never be wrongly closed.
 *    With no terms (no titles configured, or no hints) the unscoped list is
 *    read, up to the safety ceiling.
 *  - We paginate the FULL scoped list (so closed detection sees every fetched
 *    fingerprint), with a safety ceiling; descriptions are LAZY + CAPPED to the
 *    newest N postings, fetched serially. `postedOn` in the list is relative
 *    ("Posted Yesterday") and unusable; the detail's `startDate` is the real
 *    posting date, so detail-fetched (newest, enrichable) jobs get an accurate
 *    postedAt and the rest lean on firstSeenAt + the baseline-poll grounding
 *    (§5.6) — exactly the jobs that can alert are the ones we detail.
 */

const PAGE_SIZE = 20;
const MAX_TOTAL = 400; // safety ceiling on the scoped list per poll
const DETAIL_DELAY_MS = 120; // politeness between serial detail fetches
/**
 * The scoped searches for one poll, unioned: the policy-derived terms, or a
 * single unscoped search when there are none. Workday's searchText is
 * full-text (title and body), so one word matches broadly and multi-word
 * terms match loosely; the title filter decides what is kept.
 */
export function workdaySearchTexts(hints?: FetchHints): string[] {
  const terms = (hints?.searchTerms ?? []).map((t) => t.trim()).filter(Boolean);
  return terms.length > 0 ? [...new Set(terms)] : [""];
}

const DIRECT_URL_PATTERN =
  /([a-z0-9][a-z0-9-]*)\.(wd\d+)\.myworkdayjobs\.com\/(?:[a-z]{2}-[A-Z]{2}\/)?([A-Za-z0-9_-]+)/i;

const jobPostingSchema = z
  .object({
    title: z.string().min(1),
    externalPath: z.string().min(1),
    locationsText: z.string().nullish(),
    remoteType: z.string().nullish(),
    /** Relative: "Posted Today", "Posted Yesterday", "Posted 9 Days Ago", "Posted 30+ Days Ago". */
    postedOn: z.string().nullish(),
    /** Stamped by fetchPostings: when the list was read, the anchor for `postedOn`. */
    _fetchedAt: z.string().nullish(),
    // Attached by fetchPostings from a detail call (lazy/capped):
    _detail: z
      .object({
        jobDescription: z.string().nullish(),
        startDate: z.string().nullish(),
        timeType: z.string().nullish(),
      })
      .loose()
      .nullish(),
  })
  .loose();

const listSchema = z.object({ total: z.number().nullish(), jobPostings: z.array(z.unknown()) }).loose();
const detailSchema = z.object({ jobPostingInfo: z.record(z.string(), z.unknown()).nullish() }).loose();

interface WorkdayParts {
  tenant: string;
  wd: string;
  site: string;
  host: string;
}

/** atsSlug encodes the three Workday coordinates: "{tenant}/{wd}/{site}". */
function parseSlug(atsSlug: string): WorkdayParts {
  const [tenant, wd, site] = atsSlug.split("/");
  if (!tenant || !wd || !site) throw new Error(`bad workday atsSlug: ${atsSlug}`);
  return { tenant, wd, site, host: `https://${tenant}.${wd}.myworkdayjobs.com` };
}

function mapWorkplace(remoteType: string | null | undefined): WorkplaceType {
  const t = (remoteType ?? "").toLowerCase();
  if (t.includes("fully remote") || t === "remote") return "remote";
  if (t.includes("partially") || t.includes("hybrid")) return "hybrid";
  if (t.includes("office") || t.includes("on-site") || t.includes("onsite")) return "onsite";
  return "unknown";
}

function mapTimeType(timeType: string | null | undefined): EmploymentType {
  const t = (timeType ?? "").toLowerCase().replace(/[^a-z]/g, "");
  if (t.startsWith("fulltime")) return "full_time";
  if (t.startsWith("parttime")) return "part_time";
  return "unknown";
}

/**
 * Days ago from a Workday `postedOn` string, or null when it cannot be read.
 * "30+" reads as 30, which is past every freshness ceiling, as it should be.
 */
export function parsePostedOnDaysAgo(postedOn: string | null | undefined): number | null {
  const text = (postedOn ?? "").toLowerCase();
  if (/\btoday\b/.test(text)) return 0;
  if (/\byesterday\b/.test(text)) return 1;
  const match = /(\d+)\+?\s*days?\s+ago/.exec(text);
  return match ? Number(match[1]) : null;
}

/**
 * The posting's calendar day, from the detail's `startDate` when this cycle
 * fetched one, else from the list's relative `postedOn` anchored to when the
 * list was read. Without this, a row with no date falls back to first-seen
 * and reads as maximally fresh, so a months-old listing newly matched by a
 * search term could fire an instant alert. Both sources are calendar days, so the result is day precision and
 * the freshness gate measures it the way it measures TheirStack's dates.
 */
export function workdayPostedDay(
  startDate: string | null | undefined,
  postedOn: string | null | undefined,
  fetchedAt: string | null | undefined,
): string | undefined {
  if (startDate && /^\d{4}-\d{2}-\d{2}/.test(startDate)) return `${startDate.slice(0, 10)}T00:00:00.000Z`;
  const daysAgo = parsePostedOnDaysAgo(postedOn);
  if (daysAgo === null || !fetchedAt) return undefined;
  const anchor = new Date(fetchedAt);
  if (Number.isNaN(anchor.getTime())) return undefined;
  const day = new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(), anchor.getUTCDate() - daysAgo));
  return day.toISOString();
}

/** "day" for a detail startDate, "unknown" for a relative postedOn estimate. */
export function workdayDatePrecision(
  startDate: string | null | undefined,
  postedOn: string | null | undefined,
  fetchedAt: string | null | undefined,
): "day" | "unknown" | undefined {
  if (startDate && /^\d{4}-\d{2}-\d{2}/.test(startDate)) return "day";
  return workdayPostedDay(startDate, postedOn, fetchedAt) ? "unknown" : undefined;
}

async function postJson(url: string, body: unknown): Promise<unknown> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "User-Agent": USER_AGENT, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`workday HTTP ${res.status}`);
  return res.json();
}

export const workdayAdapter: BoardAdapter = {
  id: "workday",

  async detect(careersUrl: string): Promise<DetectResult | null> {
    const m = careersUrl.match(DIRECT_URL_PATTERN);
    if (!m) return null;
    return {
      atsType: "workday",
      atsSlug: `${m[1].toLowerCase()}/${m[2].toLowerCase()}/${m[3]}`, // tenant/wd/site (site case-preserved)
      confidence: "high",
      method: "direct_url",
    };
  },

  async fetchPostings(company: CompanyRecord, deadlineMs?: number, hints?: FetchHints): Promise<RawPosting[]> {
    if (!company.atsSlug) throw new Error(`company ${company.name} has no atsSlug`);
    const { tenant, site, host } = parseSlug(company.atsSlug);
    const jobsUrl = `${host}/wday/cxs/${tenant}/${site}/jobs`;
    const overBudget = () => deadlineMs != null && Date.now() >= deadlineMs;

    // 1. Paginate the FULL scoped list for every search term, unioned and
    //    deduped on externalPath (one posting matches several terms). Closed
    //    detection needs every fingerprint the union contains, and the union IS
    //    the ingested set, so a job outside it is never ingested and therefore
    //    can never be wrongly closed.
    //    If the budget runs out mid-pagination we CANNOT return the partial
    //    list: closed-job detection would mark every not-yet-fetched open role
    //    as closed. Yield by throwing instead — the orchestrator soft-skips
    //    this company (no failure, no closes) and re-polls it next tick.
    // Anchor for the relative `postedOn` strings.
    const fetchedAt = new Date().toISOString();
    const seenPaths = new Set<string>();
    const postings: Array<z.infer<typeof jobPostingSchema>> = [];
    for (const searchText of workdaySearchTexts(hints)) {
      let termCount = 0;
      for (let offset = 0; offset < MAX_TOTAL; offset += PAGE_SIZE) {
        if ((offset > 0 || postings.length > 0) && overBudget()) {
          throw new PollBudgetExceededError(
            `workday pagination for ${company.name} exceeded the poll budget on "${searchText}" at offset ${offset}`,
          );
        }
        const page = listSchema.parse(
          await postJson(jobsUrl, { limit: PAGE_SIZE, offset, searchText, appliedFacets: {} }),
        );
        // Per item, not per page: one listing without a title or path (Alkami's
        // board serves these intermittently) used to throw and fail the whole
        // board's poll. A malformed row is skipped; the rest are still news.
        const batch = page.jobPostings.flatMap((p) => {
          const parsed = jobPostingSchema.safeParse(p);
          return parsed.success ? [parsed.data] : [];
        });
        for (const posting of batch) {
          if (seenPaths.has(posting.externalPath)) continue;
          seenPaths.add(posting.externalPath);
          postings.push({ ...posting, _fetchedAt: fetchedAt });
        }
        termCount += batch.length;
        const total = page.total ?? termCount;
        if (batch.length === 0 || termCount >= total) break;
      }
    }

    // 2. Lazy + capped descriptions, for the postings that need one: serial, with a small delay. A detail failure never sinks the
    //    board; that posting keeps descriptionHtml="" and is retried next
    //    cycle. Best-effort AFTER the full list is fetched, so running out of
    //    budget here is safe: stop early and return the complete list.
    const queue = planDetailFetches(
      postings.map((p) => ({ title: p.title, applyUrl: `${host}/${site}${p.externalPath}` })),
      hints,
    );
    for (let n = 0; n < queue.length; n += 1) {
      if (overBudget()) break;
      const posting = postings[queue[n]];
      try {
        const detail = detailSchema.parse(
          await fetchJson(`${host}/wday/cxs/${tenant}/${site}${posting.externalPath}`),
        );
        const info = detail.jobPostingInfo ?? {};
        posting._detail = {
          jobDescription: typeof info.jobDescription === "string" ? info.jobDescription : null,
          startDate: typeof info.startDate === "string" ? info.startDate : null,
          timeType: typeof info.timeType === "string" ? info.timeType : null,
        };
      } catch {
        // leave _detail undefined → descriptionHtml="" this cycle
      }
      if (n < queue.length - 1) await new Promise((r) => setTimeout(r, DETAIL_DELAY_MS));
    }

    return postings;
  },

  normalize(raw: RawPosting, company: CompanyRecord): CanonicalJobPostingDraft {
    const posting = jobPostingSchema.parse(raw);
    const { tenant, wd, site } = parseSlug(company.atsSlug ?? "");
    const host = `https://${tenant}.${wd}.myworkdayjobs.com`;

    const locations: string[] = [];
    if (posting.locationsText?.trim()) locations.push(posting.locationsText.trim());

    const detail = posting._detail;
    return {
      source: "workday",
      companyRef: company.id,
      title: posting.title.trim(),
      locations,
      workplaceType: mapWorkplace(posting.remoteType),
      employmentType: mapTimeType(detail?.timeType),
      descriptionHtml: detail?.jobDescription ?? "",
      // Stable, slug-free posting URL → consistent fingerprint for dedup.
      applyUrl: `${host}/${site}${posting.externalPath}`,
      postedAt: workdayPostedDay(detail?.startDate, posting.postedOn, posting._fetchedAt),
      // A detail `startDate` is a calendar day; a relative `postedOn` ("Posted
      // 3 Days Ago", "30+ Days Ago") is an estimate anchored to our clock,
      // and the freshness gate treats it as such.
      postedAtPrecision: workdayDatePrecision(detail?.startDate, posting.postedOn, posting._fetchedAt),
      raw,
    };
  },
};

/**
 * One posting's description from its stored apply URL: used to
 * backfill rows stored with an empty body. Null when the URL is not a Workday
 * posting or the detail call fails.
 */
export async function fetchWorkdayDescription(applyUrl: string): Promise<string | null> {
  const match = /^https:\/\/([a-z0-9-]+)\.(wd\d+)\.myworkdayjobs\.com\/([A-Za-z0-9_-]+)(\/.+)$/i.exec(applyUrl);
  if (!match) return null;
  const [, tenant, wd, site, externalPath] = match;
  try {
    const detail = detailSchema.parse(
      await fetchJson(`https://${tenant}.${wd}.myworkdayjobs.com/wday/cxs/${tenant}/${site}${externalPath}`),
    );
    const body = detail.jobPostingInfo?.jobDescription;
    return typeof body === "string" && body.trim() ? body : null;
  } catch {
    return null;
  }
}
