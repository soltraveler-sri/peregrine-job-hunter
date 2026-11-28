/**
 * What an apply URL tells us about the employer and about verifiability.
 *
 * Two failures in the 2026-08 audit trace back to this file not existing:
 *
 *  1. Instant alerts fired on aggregator records with no employer board behind
 *     them. One of them (Epiq) could not be found on the employer's own board
 *     at all. The pipeline must never assert a role is live on the strength of
 *     an aggregator alone.
 *  2. Two postings hosted on `ats.rippling.com` were attributed to "Rippling",
 *     because the aggregator reports the ATS vendor as the company. The ATS
 *     host is never the employer, and the tenant path segment usually names the
 *     employer that the aggregator got wrong.
 *
 * Pure string work: no network, no clock, no I/O.
 */

export interface AtsTenant {
  /** The ATS vendor, lowercased ("greenhouse", "rippling", "workday", ...). */
  vendor: string;
  /** The board slug, which is the employer's tenant on that vendor. */
  tenant: string;
}

/**
 * Host suffix to tenant extractor. Order matters only for hosts that could
 * match more than one entry, which none currently do.
 */
const ATS_HOSTS: Array<{
  vendor: string;
  match: (host: string) => boolean;
  tenant: (host: string, path: string) => string | null;
}> = [
  {
    vendor: "greenhouse",
    match: (h) => h.endsWith("greenhouse.io"),
    // boards.greenhouse.io/<tenant>/... and job-boards.greenhouse.io/<tenant>/...
    tenant: (_h, p) => segment(p, 0),
  },
  {
    vendor: "lever",
    match: (h) => h.endsWith("lever.co"),
    tenant: (_h, p) => segment(p, 0),
  },
  {
    vendor: "ashby",
    match: (h) => h.endsWith("ashbyhq.com"),
    tenant: (_h, p) => segment(p, 0),
  },
  {
    vendor: "workday",
    match: (h) => h.includes(".myworkdayjobs.com"),
    // <tenant>.wdN.myworkdayjobs.com
    tenant: (h) => h.split(".")[0] ?? null,
  },
  {
    vendor: "smartrecruiters",
    match: (h) => h.endsWith("smartrecruiters.com"),
    tenant: (_h, p) => segment(p, 0),
  },
  {
    vendor: "breezy",
    match: (h) => h.endsWith("breezy.hr"),
    tenant: (h) => h.split(".")[0] ?? null,
  },
  {
    vendor: "rippling",
    match: (h) => h === "ats.rippling.com" || h.endsWith(".ats.rippling.com"),
    // ats.rippling.com/<tenant>/jobs/<id>
    tenant: (_h, p) => segment(p, 0),
  },
  {
    vendor: "workable",
    match: (h) => h.endsWith("workable.com"),
    tenant: (_h, p) => segment(p, 0),
  },
  {
    vendor: "bamboohr",
    match: (h) => h.endsWith("bamboohr.com"),
    tenant: (h) => h.split(".")[0] ?? null,
  },
  {
    vendor: "jazzhr",
    match: (h) => h.endsWith("applytojob.com"),
    tenant: (h) => h.split(".")[0] ?? null,
  },
  {
    vendor: "recruitee",
    match: (h) => h.endsWith("recruitee.com"),
    tenant: (h) => h.split(".")[0] ?? null,
  },
  {
    vendor: "teamtailor",
    match: (h) => h.endsWith("teamtailor.com"),
    tenant: (h) => h.split(".")[0] ?? null,
  },
  {
    vendor: "personio",
    match: (h) => h.endsWith("personio.de") || h.endsWith("jobs.personio.com"),
    tenant: (h) => h.split(".")[0] ?? null,
  },
  {
    vendor: "icims",
    match: (h) => h.endsWith("icims.com"),
    tenant: (h) => h.split(".")[0] ?? null,
  },
  {
    vendor: "jobvite",
    match: (h) => h.endsWith("jobvite.com"),
    tenant: (_h, p) => segment(p, 0),
  },
  {
    vendor: "successfactors",
    match: (h) => h.endsWith("successfactors.com") || h.endsWith("sapsf.com"),
    tenant: (h) => h.split(".")[0] ?? null,
  },
  {
    vendor: "paylocity",
    match: (h) => h.endsWith("paylocity.com"),
    tenant: (_h, p) => segment(p, 0),
  },
  {
    vendor: "dayforce",
    match: (h) => h.endsWith("dayforcehcm.com") || h.endsWith("dayforce.com"),
    tenant: (_h, p) => segment(p, 0),
  },
  {
    vendor: "trinet",
    match: (h) => h.endsWith("trinethire.com"),
    tenant: (h) => h.split(".")[0] ?? null,
  },
  {
    vendor: "oracle",
    match: (h) => h.endsWith("oraclecloud.com"),
    tenant: (_h, p) => segment(p, 0),
  },
  {
    vendor: "kula",
    match: (h) => h.endsWith("kula.ai"),
    tenant: (_h, p) => segment(p, 0),
  },
  {
    vendor: "taleo",
    match: (h) => h.endsWith("taleo.net"),
    tenant: (h) => h.split(".")[0] ?? null,
  },
];

/**
 * Job boards and aggregators. A posting whose apply URL lives here has no
 * employer board behind it as far as this pipeline can tell, so it can be
 * digested but never alerted on, and never treated as confirmation the
 * requisition is open.
 */
export const AGGREGATOR_HOSTS = [
  "linkedin.com",
  "indeed.com",
  "glassdoor.com",
  "ziprecruiter.com",
  "jobicy.com",
  "theirstack.com",
  "builtin.com",
  "builtinnyc.com",
  "builtinsf.com",
  "builtinaustin.com",
  "builtinchicago.org",
  "builtincolorado.com",
  "builtinboston.com",
  "builtinla.com",
  "builtinseattle.com",
  "wellfound.com",
  "angel.co",
  "dice.com",
  "monster.com",
  "simplyhired.com",
  "talent.com",
  "adzuna.com",
  "jooble.org",
  "lensa.com",
  "jobgether.com",
  "remoteok.com",
  "weworkremotely.com",
  "remoterocketship.com",
  "himalayas.app",
  "startup.jobs",
  "hiring.cafe",
  "otta.com",
  "welcometothejungle.com",
  "getro.com",
  // Fractional Jobs routes every application through its own intro form and
  // anonymises many employers, so a posting there is never board-verified.
  "fractionaljobs.io",
  "jobs.workable.com/search",
] as const;

/** Vendor names an aggregator sometimes reports as the employer. */
export const ATS_VENDOR_NAMES = new Set([
  "rippling",
  "greenhouse",
  "lever",
  "ashby",
  "ashbyhq",
  "workday",
  "smartrecruiters",
  "breezy",
  "breezyhr",
  "workable",
  "bamboohr",
  "jazzhr",
  "recruitee",
  "teamtailor",
  "personio",
  "icims",
  "jobvite",
  "successfactors",
  "paylocity",
  "dayforce",
  "ceridian",
  "trinet",
  "taleo",
  "kula",
  "oraclecloud",
  "jobgether",
  "lensa",
]);

function segment(path: string, index: number): string | null {
  const parts = path.split("/").filter(Boolean);
  const value = parts[index];
  if (!value) return null;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/** True when the apply URL points at a known aggregator rather than an employer. */
export function isAggregatorUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  const host = hostOf(url);
  if (!host) return false;
  return AGGREGATOR_HOSTS.some((domain) => hostMatches(host, domain.split("/")[0]));
}

/** The ATS vendor and employer tenant behind an apply URL, when it is an ATS. */
export function atsTenantFromUrl(url: string | null | undefined): AtsTenant | null {
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  for (const entry of ATS_HOSTS) {
    if (!entry.match(host)) continue;
    const tenant = entry.tenant(host, parsed.pathname);
    if (!tenant) return null;
    // Path prefixes that are routing, not tenants.
    if (["jobs", "job", "careers", "embed", "search", "en-us", "api"].includes(tenant.toLowerCase()))
      return null;
    return { vendor: entry.vendor, tenant };
  }
  return null;
}

/**
 * Whether this URL counts as the employer's own board: either a recognised ATS
 * tenant, or a host that is neither an aggregator nor an ATS vendor (which
 * means it is the employer's own careers site). A missing or unparseable URL is
 * never verified.
 */
export function isEmployerBoardUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  const host = hostOf(url);
  if (!host) return false;
  if (isAggregatorUrl(url)) return false;
  if (atsTenantFromUrl(url)) return true;
  // An unrecognised host is the employer's own site unless its registrable core
  // is a known ATS vendor we have no tenant rule for.
  const labels = host.split(".");
  const core = labels.length >= 2 ? labels[labels.length - 2] : labels[0];
  return !ATS_VENDOR_NAMES.has(core ?? "");
}

/**
 * A display name for the employer derived from an ATS tenant slug, used only
 * when the feed reported an ATS vendor as the company. Kebab and underscore
 * slugs become spaced Title Case: "verra-opportunities" reads as "Verra
 * Opportunities", which the operator can correct, and which is strictly better
 * than filing four employers under "Rippling".
 */
export function employerNameFromTenant(tenant: string): string {
  return tenant
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .map((word) => (word.length <= 3 ? word.toUpperCase() : word[0].toUpperCase() + word.slice(1)))
    .join(" ");
}
