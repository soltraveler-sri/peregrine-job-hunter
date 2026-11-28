import { z } from "zod";
import type { CompanyRecord } from "@/db/schema";
import type { CanonicalJobPostingDraft, EmploymentType, WorkplaceType } from "@/core/types";
import type { BoardAdapter, DetectResult, FetchHints, RawPosting } from "./types";
import { AdapterHttpError, fetchJson, fetchText, postJson } from "./http";
import { planDetailFetches } from "./detail-plan";
import { jobPostingDescriptionFromHtml } from "./json-ld";

/**
 * Ashby Posting API adapter (docs/history/DESIGN.md §5.1, corrected against live
 * behavior 2026-06-11): the documented POST shape returns 401; the GET
 * variant works and includes compensation when published.
 * Endpoint: GET https://api.ashbyhq.com/posting-api/job-board/{slug}?includeCompensation=true
 *
 * Rich structured fields: `workplaceType` ("Remote"|"Hybrid"|null),
 * `isRemote`, `employmentType` ("FullTime"...), `location` +
 * `secondaryLocations[].location`, structured addresses, and
 * `compensation.summaryComponents` (Salary min/max/currency).
 *
 * Fallback (added 2026-06-17): the posting API is an opt-in org feature, so a
 * meaningful slice of live boards return 404 there (e.g. Whatnot) while their
 * hosted board at jobs.ashbyhq.com is fully populated. Those boards are served
 * by the GraphQL endpoint that powers the hosted page. On a 404 from the
 * posting API we fall back to a SINGLE GraphQL board query and reshape its rows
 * into the posting API's structure, so `normalize` stays a single code path. A
 * null jobBoard means the board genuinely no longer exists — we surface that as
 * a 404 so the orchestrator can retire the company (see pipeline).
 *
 * Why one query, not per-posting detail: the hosted endpoint rate-limits at
 * ~100 requests/window per IP, and that budget is shared across every fallback
 * board polled in a tick — a 128-posting board fetched one-detail-at-a-time
 * would both fail itself and starve its neighbours. The board list omits
 * description and posting date, so (like the breezy adapter, §8) descriptions
 * are empty and freshness leans on firstSeenAt for non-baseline polls — the
 * proxy DESIGN-V2 §5.6 already endorses once a baseline exists; the first poll
 * grounds the back-catalog regardless.
 *
 * Bodiless fallback rows: the hosted posting page carries the body as
 * schema.org JSON-LD, so postings
 * whose title could pass the filter get one, stored bodiless rows first, at
 * most ASHBY_DETAIL_CAP per board per poll: the hosted pages share the same
 * per-IP budget as the board query, and the titles the net admits are a small
 * share of any board. A row still without a body is held for a day, then scored on
 * its title.
 */
export const ASHBY_DETAIL_CAP = 8;

const ashbyJobSchema = z
  .object({
    id: z.string().min(1),
    title: z.string().min(1),
    jobUrl: z.string().min(1),
    location: z.string().nullish(),
    secondaryLocations: z
      .array(
        z
          .object({
            location: z.string().nullish(),
            address: z
              .object({
                postalAddress: z
                  .object({
                    addressRegion: z.string().nullish(),
                    addressCountry: z.string().nullish(),
                    addressLocality: z.string().nullish(),
                  })
                  .loose()
                  .nullish(),
              })
              .loose()
              .nullish(),
          })
          .loose(),
      )
      .nullish(),
    isRemote: z.boolean().nullish(),
    isListed: z.boolean().nullish(),
    workplaceType: z.string().nullish(),
    employmentType: z.string().nullish(),
    publishedAt: z.string().nullish(),
    descriptionHtml: z.string().nullish(),
    compensation: z
      .object({
        summaryComponents: z
          .array(
            z
              .object({
                compensationType: z.string().nullish(),
                currencyCode: z.string().nullish(),
                minValue: z.number().nullish(),
                maxValue: z.number().nullish(),
              })
              .loose(),
          )
          .nullish(),
      })
      .loose()
      .nullish(),
  })
  .loose();

const ashbyBoardSchema = z.object({ jobs: z.array(z.unknown()) }).loose();

const DIRECT_URL_PATTERN = /jobs\.ashbyhq\.com\/([^/?#]+)/i;

// --- GraphQL fallback (hosted job board API) -------------------------------

const GRAPHQL_URL = "https://jobs.ashbyhq.com/api/non-user-graphql";

// One query for the whole board. The list type ("brief") carries the fields a
// draft needs except description and posting date — both absent here by design
// (see the file header for why we don't fetch per-posting detail).
const BOARD_QUERY =
  "query ApiJobBoardWithTeams($organizationHostedJobsPageName: String!) { " +
  "jobBoard: jobBoardWithTeams(organizationHostedJobsPageName: $organizationHostedJobsPageName) " +
  "{ jobPostings { id title locationName secondaryLocations { locationName } " +
  "workplaceType employmentType compensationTierSummary } } }";

const gqlBoardSchema = z.object({
  data: z.object({
    jobBoard: z
      .object({
        jobPostings: z.array(
          z.object({
            id: z.string().min(1),
            title: z.string().min(1),
            locationName: z.string().nullish(),
            secondaryLocations: z
              .array(z.object({ locationName: z.string().nullish() }).loose())
              .nullish(),
            workplaceType: z.string().nullish(),
            employmentType: z.string().nullish(),
            compensationTierSummary: z.string().nullish(),
          }),
        ),
      })
      .nullable(),
  }),
});

type GraphqlPosting = NonNullable<
  z.infer<typeof gqlBoardSchema>["data"]["jobBoard"]
>["jobPostings"][number];

/**
 * Parse Ashby's compensation summary string (e.g. "$120K – $135K • Offers
 * Equity") into the posting API's structured shape. Conservative: only the
 * unambiguous "$<n>[K|M] – $<n>[K|M]" annual-USD pattern is mapped; anything
 * else leaves compensation unset rather than guessing a wrong currency/period.
 */
function parseCompensationSummary(summary: string | null | undefined): unknown {
  if (!summary) return null;
  const match = summary.match(
    /\$\s*([\d,.]+)\s*([KkMm]?)\s*[–—-]\s*\$\s*([\d,.]+)\s*([KkMm]?)/,
  );
  if (!match) return null;
  const toAmount = (digits: string, suffix: string): number => {
    let value = Number.parseFloat(digits.replace(/,/g, ""));
    if (/k/i.test(suffix)) value *= 1_000;
    else if (/m/i.test(suffix)) value *= 1_000_000;
    return Math.round(value);
  };
  const minValue = toAmount(match[1], match[2]);
  const maxValue = toAmount(match[3], match[4]);
  if (!(minValue > 0) || !(maxValue > 0)) return null;
  return {
    summaryComponents: [
      { compensationType: "Salary", currencyCode: "USD", minValue, maxValue },
    ],
  };
}

/** Reshape one GraphQL board row into the posting API's raw shape so the single
 * `normalize` path handles both sources. Apply URL is deterministic for hosted
 * boards: jobs.ashbyhq.com/{slug}/{id}. descriptionHtml/publishedAt are left
 * absent — the board list does not expose them (see the file header). */
function graphqlPostingToRaw(posting: GraphqlPosting, slug: string): RawPosting {
  const workplaceType = posting.workplaceType ?? null;
  return {
    id: posting.id,
    title: posting.title,
    jobUrl: `https://jobs.ashbyhq.com/${slug}/${posting.id}`,
    location: posting.locationName ?? null,
    secondaryLocations: (posting.secondaryLocations ?? []).map((secondary) => ({
      location: secondary.locationName ?? null,
    })),
    isRemote: (workplaceType ?? "").toLowerCase() === "remote",
    workplaceType,
    employmentType: posting.employmentType ?? null,
    compensation: parseCompensationSummary(posting.compensationTierSummary),
  };
}

async function fetchPostingsViaGraphql(slug: string, deadlineMs?: number, hints?: FetchHints): Promise<RawPosting[]> {
  const board = gqlBoardSchema.parse(
    await postJson(GRAPHQL_URL, {
      operationName: "ApiJobBoardWithTeams",
      variables: { organizationHostedJobsPageName: slug },
      query: BOARD_QUERY,
    }),
  ).data.jobBoard;
  // Null jobBoard = the board was renamed/removed. Mirror the posting API's own
  // "gone" signal so the orchestrator treats both identically.
  if (!board) {
    throw new AdapterHttpError("HTTP 404", 404, `${GRAPHQL_URL} (board ${slug})`);
  }
  const raws = board.jobPostings.map((posting) => graphqlPostingToRaw(posting, slug) as Record<string, unknown>);
  const queue = planDetailFetches(
    raws.map((raw) => ({ title: String(raw.title), applyUrl: String(raw.jobUrl) })),
    hints,
    ASHBY_DETAIL_CAP,
  );
  let failed = 0;
  for (const index of queue) {
    if (deadlineMs != null && Date.now() >= deadlineMs) break;
    try {
      const description = jobPostingDescriptionFromHtml(await fetchText(String(raws[index].jobUrl)));
      if (description) raws[index].descriptionHtml = description;
    } catch {
      failed += 1; // no body this poll; the row is held and retried
    }
  }
  if (failed > 0) console.warn(JSON.stringify({ at: "ashbyDetail", board: slug, failed }));
  return raws;
}

const WORKPLACE_MAP: Record<string, WorkplaceType> = {
  remote: "remote",
  hybrid: "hybrid",
  onsite: "onsite",
};

const EMPLOYMENT_MAP: Record<string, EmploymentType> = {
  fulltime: "full_time",
  parttime: "part_time",
  intern: "intern",
  internship: "intern",
  contract: "contract",
  temporary: "contract",
};

function toIsoOffset(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return undefined;
  return parsed.toISOString();
}

export const ashbyAdapter: BoardAdapter = {
  id: "ashby",

  async detect(careersUrl: string): Promise<DetectResult | null> {
    const match = careersUrl.match(DIRECT_URL_PATTERN);
    if (!match) return null;
    return {
      atsType: "ashby",
      atsSlug: decodeURIComponent(match[1]),
      confidence: "high",
      method: "direct_url",
    };
  },

  async fetchPostings(company: CompanyRecord, deadlineMs?: number, hints?: FetchHints): Promise<RawPosting[]> {
    if (!company.atsSlug) throw new Error(`company ${company.name} has no atsSlug`);
    const url = `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(company.atsSlug)}?includeCompensation=true`;
    try {
      const body = ashbyBoardSchema.parse(await fetchJson(url));
      // Unlisted postings are not public job ads — skip them at the source.
      return body.jobs.filter((job) => {
        const listed = (job as { isListed?: unknown }).isListed;
        return listed !== false;
      });
    } catch (error) {
      // Posting API not enabled for this org → fall back to the hosted-board
      // GraphQL endpoint. Any other error (timeout, 5xx, malformed) propagates.
      if (error instanceof AdapterHttpError && error.status === 404) {
        return fetchPostingsViaGraphql(company.atsSlug, deadlineMs, hints);
      }
      throw error;
    }
  },

  normalize(raw: RawPosting, company: CompanyRecord): CanonicalJobPostingDraft {
    const job = ashbyJobSchema.parse(raw);

    const locations: string[] = [];
    const push = (value: string | null | undefined) => {
      const trimmed = (value ?? "").trim();
      if (trimmed && !locations.includes(trimmed)) locations.push(trimmed);
    };
    push(job.location);
    for (const secondary of job.secondaryLocations ?? []) {
      push(secondary.location);
      // Structured address gives region/country the free-text string may
      // lack, e.g. "Miami, FL" + addressRegion "Florida", country "USA".
      const postal = secondary.address?.postalAddress;
      if (postal?.addressRegion && postal?.addressCountry) {
        push(`${postal.addressRegion}, ${postal.addressCountry}`);
      }
    }

    // workplaceType is the most specific signal; isRemote backs it up.
    let workplaceType: WorkplaceType =
      WORKPLACE_MAP[(job.workplaceType ?? "").toLowerCase()] ?? "unknown";
    if (workplaceType === "unknown" && job.isRemote === true) workplaceType = "remote";

    const draft: CanonicalJobPostingDraft = {
      source: "ashby",
      companyRef: company.id,
      title: job.title.trim(),
      locations,
      workplaceType,
      employmentType:
        EMPLOYMENT_MAP[(job.employmentType ?? "").toLowerCase()] ?? "unknown",
      descriptionHtml: job.descriptionHtml ?? "",
      applyUrl: job.jobUrl,
      postedAt: toIsoOffset(job.publishedAt),
      raw,
    };

    const salaryComponents = (job.compensation?.summaryComponents ?? []).filter(
      (component) => (component.compensationType ?? "").toLowerCase() === "salary",
    );
    // Boards can publish bands per currency (Ramp lists USD and CAD);
    // prefer USD, else take the first.
    const salary =
      salaryComponents.find((c) => (c.currencyCode ?? "").toUpperCase() === "USD") ??
      salaryComponents[0];
    if (salary) {
      if (salary.minValue != null && salary.minValue > 0) {
        draft.compMin = Math.round(salary.minValue);
      }
      if (salary.maxValue != null && salary.maxValue > 0) {
        draft.compMax = Math.round(salary.maxValue);
      }
      if (salary.currencyCode) draft.compCurrency = salary.currencyCode.toUpperCase();
    }

    return draft;
  },
};
