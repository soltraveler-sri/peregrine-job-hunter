import { z } from "zod";
import type { CompanyRecord } from "@/db/schema";
import type { CanonicalJobPostingDraft, EmploymentType, WorkplaceType } from "@/core/types";
import type { BoardAdapter, DetectResult, RawPosting } from "./types";
import { fetchJson, PollBudgetExceededError, USER_AGENT } from "./http";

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
 *  - SCOPED fetch via searchText="product": Workday tenants are large
 *    (100s–1000s of reqs); scoping keeps it to a few pages. Closed detection
 *    stays accurate for the product subset — non-product jobs are never
 *    ingested, so they can never be wrongly closed. (Trade-off: a bare "APM"
 *    title without the word "product" is missed; rare.)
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
const DETAIL_CAP = 15; // newest-N descriptions per cycle (lazy backfill)
const DETAIL_DELAY_MS = 120; // politeness between serial detail fetches
const SEARCH_TEXT = "product";

const DIRECT_URL_PATTERN =
  /([a-z0-9][a-z0-9-]*)\.(wd\d+)\.myworkdayjobs\.com\/(?:[a-z]{2}-[A-Z]{2}\/)?([A-Za-z0-9_-]+)/i;

const jobPostingSchema = z
  .object({
    title: z.string().min(1),
    externalPath: z.string().min(1),
    locationsText: z.string().nullish(),
    remoteType: z.string().nullish(),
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

function toIsoOffset(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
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

  async fetchPostings(company: CompanyRecord, deadlineMs?: number): Promise<RawPosting[]> {
    if (!company.atsSlug) throw new Error(`company ${company.name} has no atsSlug`);
    const { tenant, site, host } = parseSlug(company.atsSlug);
    const jobsUrl = `${host}/wday/cxs/${tenant}/${site}/jobs`;
    const overBudget = () => deadlineMs != null && Date.now() >= deadlineMs;

    // 1. Paginate the FULL scoped list (closed detection needs every fingerprint).
    //    If the budget runs out mid-pagination we CANNOT return the partial list:
    //    closed-job detection would mark every not-yet-fetched open role as
    //    closed. Yield by throwing instead — the orchestrator soft-skips this
    //    company (no failure, no closes) and re-polls it next tick.
    const postings: Array<z.infer<typeof jobPostingSchema>> = [];
    for (let offset = 0; offset < MAX_TOTAL; offset += PAGE_SIZE) {
      if (offset > 0 && overBudget()) {
        throw new PollBudgetExceededError(
          `workday pagination for ${company.name} exceeded the poll budget at offset ${offset}`,
        );
      }
      const page = listSchema.parse(
        await postJson(jobsUrl, { limit: PAGE_SIZE, offset, searchText: SEARCH_TEXT, appliedFacets: {} }),
      );
      const batch = page.jobPostings.map((p) => jobPostingSchema.parse(p));
      postings.push(...batch);
      const total = page.total ?? postings.length;
      if (batch.length === 0 || postings.length >= total) break;
    }

    // 2. Lazy + capped descriptions for the newest N (the enrichable ones; §5.6).
    //    Serial, with a small delay. A detail failure never sinks the board —
    //    that posting just keeps descriptionHtml="" and is retried next cycle.
    //    These are best-effort AFTER the full list is fetched, so running out of
    //    budget here is safe: stop early and return the complete list with
    //    whatever descriptions we got (the rest are backfilled next cycle).
    for (let i = 0; i < Math.min(DETAIL_CAP, postings.length); i += 1) {
      if (overBudget()) break;
      try {
        const detail = detailSchema.parse(
          await fetchJson(`${host}/wday/cxs/${tenant}/${site}${postings[i].externalPath}`),
        );
        const info = detail.jobPostingInfo ?? {};
        postings[i]._detail = {
          jobDescription: typeof info.jobDescription === "string" ? info.jobDescription : null,
          startDate: typeof info.startDate === "string" ? info.startDate : null,
          timeType: typeof info.timeType === "string" ? info.timeType : null,
        };
      } catch {
        // leave _detail undefined → descriptionHtml="" this cycle
      }
      if (i < Math.min(DETAIL_CAP, postings.length) - 1) {
        await new Promise((r) => setTimeout(r, DETAIL_DELAY_MS));
      }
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
      // List `postedOn` is relative; the detail's startDate is the real date.
      // Without a detail this cycle, leave undefined — firstSeenAt + baseline
      // grounding (§5.6) handle freshness for the (older, non-detailed) tail.
      postedAt: toIsoOffset(detail?.startDate),
      raw,
    };
  },
};
