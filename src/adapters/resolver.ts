import type { AtsType, DetectResult } from "./types";
import { ensureAdaptersRegistered, listAdapters } from "./index";
import { AdapterHttpError, fetchJson, USER_AGENT, FETCH_TIMEOUT_MS } from "./http";

/**
 * ATS resolver (docs/history/DESIGN.md §5.2): given a company name and/or careers URL,
 * determine (atsType, atsSlug).
 *
 *   1. Direct ATS URL → adapter.detect (high confidence)
 *   2. Careers-page HTML inspection for embedded ATS references (medium)
 *   3. Slug probing against each ATS endpoint (low/medium)
 *   4. null → caller stores company as resolve_failed for manual review
 */

/**
 * Careers-page ATS patterns. `slug` builds the board slug from the match when
 * it isn't simply capture group 1 (Workday's slug is `tenant/wd/site`).
 */
const PAGE_PATTERNS: Array<{
  atsType: AtsType;
  pattern: RegExp;
  slug?: (m: RegExpMatchArray) => string;
}> = [
  {
    atsType: "greenhouse",
    pattern:
      /(?:boards|job-boards)(?:\.eu)?\.greenhouse\.io\/(?:embed\/job_board(?:\/js)?\?(?:[^"'#]*&)?for=)?([A-Za-z0-9_-]+)/i,
  },
  {
    atsType: "greenhouse",
    pattern: /boards-api\.greenhouse\.io\/v1\/boards\/([A-Za-z0-9_-]+)/i,
  },
  { atsType: "lever", pattern: /jobs(?:\.eu)?\.lever\.co\/([A-Za-z0-9_-]+)/i },
  { atsType: "lever", pattern: /api\.lever\.co\/v0\/postings\/([A-Za-z0-9_-]+)/i },
  { atsType: "ashby", pattern: /jobs\.ashbyhq\.com\/([A-Za-z0-9_%-]+)/i },
  {
    atsType: "ashby",
    pattern: /api\.ashbyhq\.com\/posting-api\/job-board\/([A-Za-z0-9_%-]+)/i,
  },
  { atsType: "breezy", pattern: /([a-z0-9][a-z0-9-]*)\.breezy\.hr/i },
  // SmartRecruiters identifiers are case-sensitive — keep the captured case.
  { atsType: "smartrecruiters", pattern: /(?:jobs|careers)\.smartrecruiters\.com\/([A-Za-z0-9._-]+)/ },
  {
    atsType: "smartrecruiters",
    pattern: /api\.smartrecruiters\.com\/v1\/companies\/([A-Za-z0-9._-]+)/,
  },
  // Workday — the adapter exists but had no detection pattern. The board slug is
  // `{tenant}/{wd}/{site}`; skip an optional locale segment (en-US/) before the
  // site. e.g. bigcommerce.wd12.myworkdayjobs.com/Commerce → bigcommerce/wd12/Commerce.
  {
    atsType: "workday",
    pattern:
      /([a-z0-9][a-z0-9-]*)\.(wd\d+)\.myworkdayjobs\.com\/(?:[a-z]{2}-[a-z]{2}\/)?([A-Za-z0-9_-]+)/i,
    slug: (m) => `${m[1].toLowerCase()}/${m[2].toLowerCase()}/${m[3]}`,
  },
];

/** Slugs that appear in ATS URLs but are never company boards. */
const SLUG_BLOCKLIST = new Set(["embed", "job_board", "js", "v1", "v0", "wp-content", "api", "en-us"]);

/**
 * A SmartRecruiters board only counts if its newest posting is recent. Several
 * large employers (Uber, Wayfair, BigCommerce) have abandoned SR accounts that
 * still answer with `totalFound > 0` but whose newest posting is from 2015–2021
 * — polling those would surface years-dead "test" jobs. 180 days cleanly
 * separates a live board from a long-abandoned stub.
 */
const SR_FRESHNESS_MS = 180 * 24 * 60 * 60 * 1000;

/** Does this (atsType, slug) answer with a valid board? Used by stage 3 and the dashboard's re-probe. */
export async function probeSlug(atsType: AtsType, slug: string): Promise<boolean> {
  try {
    switch (atsType) {
      case "greenhouse": {
        const body = (await fetchJson(
          `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs`,
        )) as { jobs?: unknown };
        return Array.isArray(body.jobs);
      }
      case "lever": {
        const body = await fetchJson(
          `https://api.lever.co/v0/postings/${slug}?mode=json&limit=1`,
        );
        return Array.isArray(body);
      }
      case "ashby": {
        const body = (await fetchJson(
          `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(slug)}`,
        )) as { jobs?: unknown };
        return Array.isArray(body.jobs);
      }
      case "breezy": {
        const body = await fetchJson(`https://${slug}.breezy.hr/json`);
        return Array.isArray(body);
      }
      case "smartrecruiters": {
        // The postings endpoint 200s for any string, and even returns
        // totalFound>0 for long-abandoned accounts — so require openings AND a
        // RECENT newest posting (dodges the Uber/Wayfair 2015-2021 stubs).
        const body = (await fetchJson(
          `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(slug)}/postings?limit=10`,
        )) as { content?: Array<{ releasedDate?: string }>; totalFound?: number };
        if (!Array.isArray(body.content) || (body.totalFound ?? 0) === 0) return false;
        const newest = body.content
          .map((c) => c.releasedDate)
          .filter((d): d is string => Boolean(d))
          .sort()
          .at(-1);
        return Boolean(newest) && Date.now() - new Date(newest as string).getTime() < SR_FRESHNESS_MS;
      }
      case "workday": {
        // slug = "{tenant}/{wd}/{site}" — confirm the CXS jobs endpoint answers.
        const [tenant, wd, site] = slug.split("/");
        if (!tenant || !wd || !site) return false;
        const res = await fetch(
          `https://${tenant}.${wd}.myworkdayjobs.com/wday/cxs/${tenant}/${site}/jobs`,
          {
            method: "POST",
            headers: { "User-Agent": USER_AGENT, "Content-Type": "application/json" },
            body: JSON.stringify({ limit: 1, offset: 0, searchText: "", appliedFacets: {} }),
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
          },
        );
        if (!res.ok) return false;
        const body = (await res.json()) as { jobPostings?: unknown };
        return Array.isArray(body.jobPostings);
      }
    }
  } catch (error) {
    if (error instanceof AdapterHttpError) return false;
    return false;
  }
}

export function candidateSlugs(name: string): string[] {
  const base = name.trim().toLowerCase();
  const kebab = base.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const squashed = base.replace(/[^a-z0-9]/g, "");
  const candidates = [kebab, squashed];
  // Drop common legal suffixes: "Acme Inc" → "acme"
  const stripped = kebab.replace(/-(inc|llc|labs|co|corp|hq|ai)$/, "");
  if (stripped) candidates.push(stripped);
  return [...new Set(candidates.filter(Boolean))];
}

/**
 * Candidate board slugs derived from the careers-url DOMAIN, not the display
 * name — many boards key off the domain ("varomoney.com" → `varomoney`, which
 * "Varo" alone never generates). Also de-glues careers-site prefixes
 * ("lifeatcanva.com" → `canva`). Additive: wrong guesses just fail the probe.
 */
/**
 * Domains that are hosting platforms or ATS vendors, never the employer — a
 * careers page hosted on notion.site would otherwise derive the slug "notion"
 * and match Notion's real Ashby board (a cross-company false positive).
 */
const DOMAIN_PLATFORM_BLOCKLIST = new Set([
  "notion", "webflow", "carrd", "framer", "wixsite", "wix", "squarespace", "weebly", "godaddy",
  "github", "gitlab", "google", "sites", "bubbleapps", "super", "softr", "glide", "replit",
  "greenhouse", "lever", "ashby", "ashbyhq", "smartrecruiters", "myworkdayjobs", "workday",
  "breezy", "dover", "gem", "comeet", "paycom", "deel", "bamboohr", "workable", "recruitee",
  "teamtailor", "personio", "rippling", "ashbyhq",
]);

export function domainSlugs(careersUrl: string): string[] {
  let host: string;
  try {
    host = new URL(careersUrl).host.toLowerCase();
  } catch {
    return [];
  }
  const drop = new Set(["www", "careers", "career", "jobs", "job", "apply", "boards", "work", "talent", "hire", "join"]);
  const labels = host.split(".").filter((l) => !drop.has(l));
  // The registrable core label, i.e. the one before the TLD.
  const core = (labels.length >= 2 ? labels[labels.length - 2] : labels[0]) ?? "";
  if (core.length < 2 || DOMAIN_PLATFORM_BLOCKLIST.has(core)) return [];
  const out = new Set<string>([core]);
  const deGlued = core.replace(/^(lifeat|life-at|joinus|join|careersat|workat|team|get)/, "");
  if (deGlued !== core && deGlued.length >= 3 && !DOMAIN_PLATFORM_BLOCKLIST.has(deGlued)) out.add(deGlued);
  return [...out];
}

/**
 * Every (atsType, slug) an ATS reference in page text yields — stage 2 probes
 * each until one answers. Exported (pure) for offline tests.
 */
export function pageAtsCandidates(text: string): Array<{ atsType: AtsType; slug: string }> {
  const out: Array<{ atsType: AtsType; slug: string }> = [];
  for (const { atsType, pattern, slug } of PAGE_PATTERNS) {
    const m = text.match(pattern);
    if (!m) continue;
    const s = decodeURIComponent(slug ? slug(m) : m[1]);
    if (SLUG_BLOCKLIST.has(s.toLowerCase())) continue;
    out.push({ atsType, slug: s });
  }
  return out;
}

export interface ResolveInput {
  name?: string;
  careersUrl: string;
}

export async function resolveAts(input: ResolveInput): Promise<DetectResult | null> {
  ensureAdaptersRegistered();

  // Stage 1 — the URL itself is an ATS URL
  for (const adapter of listAdapters()) {
    const detected = await adapter.detect(input.careersUrl);
    if (detected && !SLUG_BLOCKLIST.has(detected.atsSlug)) return detected;
  }

  // Stage 2 — fetch the careers page (following redirects), re-run stage-1
  // detection on the final URL (wise.com/jobs → wise.jobs may itself be an ATS
  // URL), then look for embedded ATS references in the HTML.
  try {
    const res = await fetch(input.careersUrl, {
      headers: { "User-Agent": USER_AGENT, Accept: "text/html,*/*" },
      redirect: "follow",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (res.url && res.url !== input.careersUrl) {
      for (const adapter of listAdapters()) {
        const detected = await adapter.detect(res.url);
        if (detected && !SLUG_BLOCKLIST.has(detected.atsSlug)) return detected;
      }
    }
    const html = res.ok ? await res.text() : "";
    for (const cand of pageAtsCandidates(html)) {
      // A page reference can be stale — verify it actually answers.
      if (await probeSlug(cand.atsType, cand.slug)) {
        return { atsType: cand.atsType, atsSlug: cand.slug, confidence: "medium", method: "page_inspection" };
      }
    }
  } catch {
    // Page unreachable — fall through to probing.
  }

  // Stage 3 — probe candidate slugs from the company NAME and the careers DOMAIN.
  const slugs = [
    ...new Set([...(input.name ? candidateSlugs(input.name) : []), ...domainSlugs(input.careersUrl)]),
  ];
  for (const slug of slugs) {
    for (const atsType of ["greenhouse", "lever", "ashby", "breezy"] as const) {
      if (await probeSlug(atsType, slug)) {
        return { atsType, atsSlug: slug, confidence: "low", method: "slug_probe" };
      }
    }
    // SmartRecruiters is case-sensitive PascalCase — try as-is + capitalized.
    // The recency guard in probeSlug rejects abandoned SR stubs.
    for (const v of new Set([slug, slug.charAt(0).toUpperCase() + slug.slice(1)])) {
      if (await probeSlug("smartrecruiters", v)) {
        return { atsType: "smartrecruiters", atsSlug: v, confidence: "low", method: "slug_probe" };
      }
    }
  }

  return null;
}
