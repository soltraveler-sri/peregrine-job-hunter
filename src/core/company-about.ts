import { companyDomainKey } from "./identity";

/**
 * Company-level evidence for the judge.
 *
 * The judge used to see `{name, tier, industryTags, stage, notes}` and nothing
 * else about the employer. Tags and notes exist only for watchlist rows, so a
 * feed-discovered employer (most of TheirStack's) arrived as a bare name, and
 * any reading of what the employer sells, who owns it or how big it is came
 * from the posting's "About us" paragraph or not at all: BetterCloud read
 * ownership `unknown` against a watchlist note naming Vista.
 *
 * Two sources, both cheap: TheirStack's `company_object`, already stored on
 * every TheirStack job row (industry, description, headcount, ticker,
 * investors), and one bounded fetch of the employer's homepage for its
 * <title> and meta description. The result is cached on the company row and
 * not fetched again for 90 days, success or not.
 */

export const ABOUT_REFRESH_MS = 90 * 24 * 60 * 60 * 1000;
export const ABOUT_MAX_CHARS = 700;
const HOMEPAGE_TIMEOUT_MS = 5_000;
const HOMEPAGE_MAX_BYTES = 256 * 1024;

export function aboutIsFresh(fetchedAt: Date | null | undefined, now: Date): boolean {
  return Boolean(fetchedAt) && now.getTime() - (fetchedAt as Date).getTime() < ABOUT_REFRESH_MS;
}

export interface TheirStackCompanyFacts {
  industry: string | null;
  description: string | null;
  employees: number | null;
  ticker: string | null;
  investors: string[];
  fundingStage: string | null;
  domain: string | null;
}

/** The useful facts from a TheirStack job row's `raw.company_object`, or null. */
export function theirStackCompanyFacts(raw: unknown): TheirStackCompanyFacts | null {
  const co = (raw as { company_object?: Record<string, unknown> } | null)?.company_object;
  if (!co || typeof co !== "object") return null;
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const investors = Array.isArray(co.investors)
    ? co.investors.map((i) => (typeof i === "string" ? i : str((i as { name?: unknown })?.name))).filter((i): i is string => Boolean(i))
    : [];
  return {
    industry: str(co.industry),
    description: str(co.seo_description) ?? str(co.long_description),
    employees: typeof co.employee_count === "number" ? co.employee_count : null,
    ticker: str(co.publicly_traded_symbol),
    investors: investors.slice(0, 5),
    fundingStage: str(co.funding_stage),
    domain: str(co.domain),
  };
}

function decodeEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
}

/** The homepage's <title> and meta (or og:) description. */
export function parseHomepageMeta(html: string): { title: string | null; description: string | null } {
  const clean = (s: string | undefined) => (s ? decodeEntities(s).replace(/\s+/g, " ").trim() || null : null);
  const title = clean(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]);
  const metaTag = (name: string) => {
    const tag = new RegExp(`<meta[^>]+(?:name|property)=["']${name}["'][^>]*>`, "i").exec(html)?.[0];
    return tag ? /content=["']([^"']*)["']/i.exec(tag)?.[1] : undefined;
  };
  return { title, description: clean(metaTag("description") ?? metaTag("og:description")) };
}

export function composeCompanyAbout(input: {
  theirStack: TheirStackCompanyFacts | null;
  homepage: { title: string | null; description: string | null } | null;
}): string | null {
  const parts: string[] = [];
  const ts = input.theirStack;
  // Third-party data lags ownership changes: a listed ticker can make the
  // model read a company as public years after a take-private. It is labelled
  // as such, and the prompt says a ticker here never outweighs a known
  // private-equity owner.
  const facts: string[] = [];
  if (ts?.industry) facts.push(`industry ${ts.industry}`);
  if (ts?.employees) facts.push(`about ${ts.employees.toLocaleString("en-US")} employees`);
  if (ts?.ticker) facts.push(`a ticker (${ts.ticker}) that may predate a take-private`);
  if (ts?.fundingStage) facts.push(`funding stage ${ts.fundingStage}`);
  if (ts?.investors.length) facts.push(`investors ${ts.investors.join(", ")}`);
  if (facts.length) parts.push(`Third-party company data, possibly out of date: ${facts.join("; ")}.`);
  if (input.homepage?.title) parts.push(`Homepage: ${input.homepage.title}.`);
  if (input.homepage?.description) parts.push(input.homepage.description);
  else if (ts?.description) parts.push(ts.description);
  const about = parts.join(" ").replace(/\s+/g, " ").trim();
  return about ? about.slice(0, ABOUT_MAX_CHARS) : null;
}

/**
 * The domain to fetch, or null. A registrable domain only: never an ATS host,
 * a hosting platform or an address (companyDomainKey rejects those).
 */
export function homepageDomain(candidates: Array<string | null | undefined>): string | null {
  for (const candidate of candidates) {
    const domain = companyDomainKey(candidate);
    if (domain && !/^[\d.]+$/.test(domain) && domain.includes(".")) return domain;
  }
  return null;
}

/** One bounded GET of the homepage. Any failure is null, never a throw. */
export async function fetchHomepageMeta(
  domain: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ title: string | null; description: string | null } | null> {
  try {
    const res = await fetchImpl(`https://${domain}/`, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; PeregrineBot/1.0)", Accept: "text/html" },
      redirect: "follow",
      signal: AbortSignal.timeout(HOMEPAGE_TIMEOUT_MS),
    });
    if (!res.ok || !res.body) return null;
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (size < HOMEPAGE_MAX_BYTES) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      size += value.length;
    }
    await reader.cancel().catch(() => undefined);
    const html = new TextDecoder().decode(Buffer.concat(chunks.map((c) => Buffer.from(c))));
    const meta = parseHomepageMeta(html);
    return meta.title || meta.description ? meta : null;
  } catch {
    return null;
  }
}
