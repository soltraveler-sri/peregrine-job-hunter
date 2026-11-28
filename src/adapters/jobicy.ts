import { z } from "zod";
import { fetchJson } from "./http";
import type { EmploymentType } from "@/core/types";
import type { FeedAdapter, FeedCursor, FeedPosting, FeedQuery, RawPosting } from "./types";

/**
 * Jobicy FeedAdapter (DESIGN-V2 §5) — the first LIVE Layer-2 feed, and the
 * first source that reaches BEYOND the watchlist (remote roles at employers
 * the user never listed → 'discovered' companies).
 *
 * Verified live (2026-06-13): a free, no-auth, sanctioned public JSON API.
 *   GET https://jobicy.com/api/v2/remote-jobs?count=50&tag=data%20scientist
 *     → { jobCount, jobs: [{ url, jobTitle, companyName, jobType[], jobGeo,
 *          jobLevel, jobDescription (HTML), pubDate (ISO), ... }] }
 * The `tag` filter genuinely narrows server-side (unlike Remotive's free tier,
 * whose params are ignored — that is why Remotive was rejected for this).
 *
 * DEDUP — load-bearing difference from TheirStack/hiring.cafe: Jobicy exposes
 * only its OWN proxy URL (jobicy.com/jobs/…), never the source ATS URL. So the
 * fingerprint of a Jobicy posting CANNOT collide with a watchlist company's
 * board-polled row (different host → different canonical URL). Cross-source
 * dedup for proxy-URL feeds is therefore enforced upstream by the orchestrator:
 * a posting that resolves to a board-polled watchlist company is SKIPPED before
 * insert (src/core/feeds.ts — "board-covered skip"). This adapter just maps
 * fields; it must not pretend the proxy URL is a source URL.
 *
 * Jobicy is a remote-only board, so workplaceType is always "remote"; US
 * eligibility is decided downstream from `jobGeo` by the normal location rules
 * (we do NOT pre-filter to geo=usa — that drops Worldwide/Anywhere roles a US
 * candidate can hold).
 */

export const JOBICY_BASE_URL = "https://jobicy.com/api/v2/remote-jobs";
const COUNT = 50; // one page per cycle; Jobicy returns the most-recent N

// ── Tolerant payload schema — every field nullish/loose so an unexpected shape
//    degrades to a skipped posting, never a thrown batch. ──────────────────────
const jobicyJobSchema = z
  .object({
    id: z.union([z.string(), z.number()]).nullish(),
    url: z.string().nullish(),
    jobTitle: z.string().nullish(),
    companyName: z.string().nullish(),
    // Jobicy sends jobType as an array of strings; accept a bare string too.
    jobType: z.union([z.array(z.string()), z.string()]).nullish(),
    jobGeo: z.string().nullish(),
    jobLevel: z.string().nullish(),
    jobDescription: z.string().nullish(),
    pubDate: z.string().nullish(),
  })
  .loose();

const responseSchema = z.object({ jobs: z.array(z.unknown()).nullish() }).loose();

interface JobicyCursor extends FeedCursor {
  /** Newest pubDate seen — informational only (Jobicy has no since-param). */
  lastPubDate?: string;
}

function toIsoOffset(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
}

function mapJobType(value: string[] | string | null | undefined): EmploymentType {
  const first = Array.isArray(value) ? value[0] : value;
  const t = (first ?? "").toLowerCase().replace(/[^a-z]/g, "");
  if (t.startsWith("fulltime")) return "full_time";
  if (t.startsWith("parttime")) return "part_time";
  if (t.startsWith("intern")) return "intern";
  if (t.startsWith("contract") || t.startsWith("freelance") || t.startsWith("temporary")) {
    return "contract";
  }
  return "unknown";
}

export const jobicyAdapter: FeedAdapter = {
  id: "jobicy",

  // No API key → always ready (the orchestrator never soft-skips it).

  async fetchNew(
    query: FeedQuery,
    cursor: FeedCursor | null,
  ): Promise<{ postings: RawPosting[]; nextCursor: FeedCursor }> {
    // Jobicy's `tag` is a single keyword, so the first include term is the
    // anchor; the prescreen + full filter handle the rest of the policy's
    // includes/excludes downstream. No titles: the latest remote jobs, untagged.
    const tag = query.titles?.[0]?.trim();
    const url = tag
      ? `${JOBICY_BASE_URL}?count=${COUNT}&tag=${encodeURIComponent(tag)}`
      : `${JOBICY_BASE_URL}?count=${COUNT}`;

    const parsed = responseSchema.parse(await fetchJson(url));
    const postings: RawPosting[] = parsed.jobs ?? [];

    // Advance the high-water mark to the newest pubDate (visibility only — we
    // cannot pass it back as a filter, so dedup leans on the fingerprint upsert
    // and the staleness gate ages out anything old).
    const prior = (cursor as JobicyCursor | null) ?? null;
    let highWater = prior?.lastPubDate;
    for (const raw of postings) {
      const pd = toIsoOffset((raw as { pubDate?: string })?.pubDate);
      if (pd && (!highWater || pd > highWater)) highWater = pd;
    }
    return { postings, nextCursor: highWater ? { lastPubDate: highWater } : {} };
  },

  normalize(raw: RawPosting): FeedPosting {
    const job = jobicyJobSchema.parse(raw);
    if (!job.jobTitle) throw new Error("jobicy posting missing jobTitle");
    if (!job.url || !/^https?:\/\//i.test(job.url)) {
      throw new Error("jobicy posting has no usable URL");
    }

    // jobGeo is a human string, often comma-joined ("Canada,  USA",
    // "EMEA,  Germany"). Split so the location rules see discrete tokens
    // ("USA" → eligible) rather than one opaque phrase.
    const locations = (job.jobGeo ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    return {
      draft: {
        source: "jobicy",
        title: job.jobTitle.trim(),
        locations,
        workplaceType: "remote", // Jobicy is a remote-only board
        employmentType: mapJobType(job.jobType),
        descriptionHtml: job.jobDescription ?? "",
        // Proxy URL only — dedup vs the watchlist is the orchestrator's
        // board-covered skip, NOT a fingerprint collision (see header).
        applyUrl: job.url,
        postedAt: toIsoOffset(job.pubDate),
        raw,
      },
      company: {
        name: job.companyName?.trim() || "(unknown)",
        // No atsHint: Jobicy never exposes the underlying source board.
      },
    };
  },
};
