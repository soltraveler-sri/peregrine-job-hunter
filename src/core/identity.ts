import { z } from "zod";
import { NON_US_PLACES, US_CITIES, US_STATES, US_STATE_CODES } from "./us-geo";
import { hasContingentEvidence } from "./filter";

/**
 * Employer and requisition identity: notions of identity coarser than an
 * apply URL.
 *
 *  - Company names: "Arctic Wolf Networks" must match the watchlist row
 *    "Arctic Wolf", or the watchlist row's notes never reach the scoring
 *    model, and the board-covered skip cannot fire, so a paid feed re-buys
 *    jobs a free board poll already has.
 *  - Requisitions: one opening listed under several aggregator URLs must be
 *    one job row and one alert, not several.
 *  - The blocklist: employers that are never the hiring organisation (gig
 *    marketplaces) are dropped before any model call.
 *
 * Everything here is pure string work with no clock and no I/O.
 */

// ---------------------------------------------------------------------------
// Company names
// ---------------------------------------------------------------------------

/**
 * Suffixes that never distinguish two employers: legal forms, plus the handful
 * of descriptive tails that aggregators add and humans drop. Deliberately
 * SHORT. Stripping words like "media", "digital", "studios" or "partners"
 * would collapse "Upwork Media LLC" onto the blocked marketplace "Upwork": a
 * normalizer that is too eager silently merges distinct employers, and on a
 * blocklist it silently hides real jobs.
 */
const NAME_SUFFIXES = [
  "inc",
  "incorporated",
  "llc",
  "ltd",
  "limited",
  "plc",
  "corp",
  "corporation",
  "co",
  "company",
  "gmbh",
  "pty",
  "holdings",
  "holding",
  "labs",
  "hq",
  "networks",
  "network",
  "systems",
  "software",
  "technologies",
  "technology",
  "international",
  "worldwide",
  // "IRIS Software Group" reaches "IRIS Software".
  "group",
];

const SUFFIX_SET = new Set(NAME_SUFFIXES);

/**
 * The comparison key for an employer name. Lowercases, drops anything in
 * parentheses or after a comma, strips trailing corporate and descriptive
 * suffixes repeatedly, then removes non-alphanumerics.
 *
 * Wider than the strict key's inc/llc/ltd/corp/co/labs/hq list, so "Arctic
 * Wolf Networks" reaches "Arctic Wolf" and "KIZEN Technologies, Inc." reaches
 * "Kizen". The key is deliberately lossy, so
 * `companyKeyCandidates` below keeps the stricter key alongside it and a
 * lookup can prefer exactness.
 */
export function normalizeCompanyName(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/\([^)]*\)/g, " ")
    .split(",")[0]
    .replace(/[^a-z0-9\s&+.-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  let words = base.split(" ").filter(Boolean);
  // Strip trailing suffixes, but never strip the last remaining word: "The
  // Group" and "Media" are then still themselves.
  while (words.length > 1 && SUFFIX_SET.has(words[words.length - 1].replace(/\./g, ""))) {
    words = words.slice(0, -1);
  }
  while (words.length > 1 && SUFFIX_SET.has(words[0].replace(/\./g, ""))) {
    words = words.slice(1);
  }
  return words.join("").replace(/[^a-z0-9]/g, "");
}

/** The strict key, so an exact match can be preferred over a loose one. */
export function strictCompanyKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/\b(inc|llc|ltd|corp|co|labs|hq)\.?$/g, "")
    .replace(/[^a-z0-9]/g, "");
}

/**
 * The name with a tagline removed: some employers publish themselves as
 * "Acme | Build Faster", which is a name plus a slogan.
 * Splitting on a pipe or an em/en dash separator recovers the name, and a name
 * with no separator is returned unchanged, so this cannot merge two employers
 * the way the suffix stripper can.
 */
export function taglineStrippedKey(name: string): string {
  const head = name.split(/\s[|•·–—]\s|\s\|\s?|\|/)[0]?.trim();
  return head && head !== name.trim() ? strictCompanyKey(head) : "";
}

/**
 * Keys to try when resolving a feed posting to an existing company row, most
 * specific first. A lookup should take the first hit.
 *
 * The loose key is a LAST resort and it is not safe on its own. Stripping
 * "Systems" lets "Veeva Systems" reach the watchlist row "Veeva", and also
 * turns "Mercury Systems", a defense contractor, into the fintech "Mercury". Strings cannot tell those apart, so
 * the resolver tries the employer's DOMAIN before falling back to this
 * (see `companyDomainKey` and the company index in core/feeds.ts).
 */
export function companyKeyCandidates(name: string): string[] {
  const keys = [strictCompanyKey(name), normalizeCompanyName(name)];
  return [...new Set(keys.filter(Boolean))];
}

/**
 * The registrable domain of a company URL, which is the one identity signal
 * that is not a guess. Hosting platforms and ATS vendors are rejected: a
 * careers page on notion.site or ats.rippling.com says nothing about who the
 * employer is.
 */
export function companyDomainKey(url: string | null | undefined): string | null {
  if (!url) return null;
  let host: string;
  try {
    host = new URL(url.includes("://") ? url : `https://${url}`).hostname.toLowerCase();
  } catch {
    return null;
  }
  host = host.replace(/^www\./, "");
  const labels = host.split(".");
  if (labels.length < 2) return null;
  const core = labels[labels.length - 2];
  if (!core || core.length < 2) return null;
  if (PLATFORM_DOMAIN_CORES.has(core)) return null;
  // Keep the registrable pair so "acme.co.uk" and "acme.com" stay distinct.
  return labels.slice(-2).join(".");
}

/** Domains that host boards or sites but are never the employer. */
const PLATFORM_DOMAIN_CORES = new Set([
  "notion", "webflow", "carrd", "framer", "wixsite", "wix", "squarespace", "weebly",
  "godaddy", "github", "gitlab", "google", "sites", "bubbleapps", "super", "softr",
  "glide", "replit", "greenhouse", "lever", "ashby", "ashbyhq", "smartrecruiters",
  "myworkdayjobs", "workday", "breezy", "dover", "gem", "comeet", "paycom", "deel",
  "bamboohr", "workable", "recruitee", "teamtailor", "personio", "rippling", "icims",
  "jobvite", "successfactors", "sapsf", "paylocity", "dayforcehcm", "trinethire",
  "oraclecloud", "taleo", "linkedin", "indeed", "jobicy", "theirstack", "builtin",
  "glassdoor", "ziprecruiter", "lensa", "jobgether",
]);

// ---------------------------------------------------------------------------
// Requisition identity
// ---------------------------------------------------------------------------

const WORK_MODE_WORDS =
  /\b(remote|hybrid|onsite|on-site|in-office|us|usa|u\.s\.|united states|anywhere|nationwide|full[- ]time|part[- ]time|contract|contractor|temporary|temp|w2|1099|fixed[- ]term|freelance)\b/g;

/**
 * Whether a trailing title segment is listing noise rather than part of the
 * position: a location, a work mode, or a requisition number. Only these are
 * stripped. Dropping every segment after the first " - " would make "Senior
 * Data Scientist - Search" and "Senior Data Scientist - Ads" one requisition,
 * and a false merge hides a real opening silently.
 */
export function isListingNoiseSegment(segment: string): boolean {
  const text = segment.toLowerCase().replace(/[()[\]]/g, " ").replace(/\s+/g, " ").trim();
  if (!text) return true;
  if (/^(?:req|requisition|job|id)?\s*#?\s*[a-z]{0,4}-?\d{3,}[a-z0-9-]*$/.test(text)) return true;
  const withoutModes = text.replace(WORK_MODE_WORDS, " ").replace(/[,;&+]|\band\b|\bor\b/g, " ").trim();
  if (!withoutModes) return true;
  // "Austin, TX", "Chicago IL", "Texas", "NY", "Toronto", "Remote - Canada".
  const place = withoutModes.replace(/\s+/g, " ").trim();
  const cityState = /^([a-z .'-]+?),?\s+([a-z]{2})$/.exec(place);
  if (cityState && US_STATE_CODES.has(cityState[2].toUpperCase())) return true;
  if (US_STATES[place] || US_STATE_CODES.has(place.toUpperCase()) || US_CITIES[place]) return true;
  if (NON_US_PLACES.has(place)) return true;
  return false;
}

/**
 * Title noise that varies between listings of one requisition: a parenthetical
 * or bracketed city, a trailing location or work mode after a dash or pipe, a
 * requisition number, and the seniority-neutral decorations aggregators add.
 * A trailing segment that names part of the position is KEPT.
 */
export function normalizeReqTitle(title: string, companyName?: string): string {
  const companyKey = companyName ? normalizeCompanyName(companyName) : "";
  const cleaned = title
    .toLowerCase()
    .replace(/\([^)]*\)/g, " ")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/\b(?:req|requisition|job)\s*#?\s*[a-z0-9-]{3,}\b/g, " ");
  const segments = cleaned.split(/\s[-–—|]\s|\s*\|\s*|\//).map((part) => part.trim());
  // A trailing segment that is just the employer's name ("| Ping Identity")
  // is listing noise too.
  const kept = segments.filter(
    (segment, index) =>
      index === 0 ||
      (!isListingNoiseSegment(segment) &&
        !(companyKey && normalizeCompanyName(segment) === companyKey)),
  );
  return kept
    .join(" ")
    .replace(WORK_MODE_WORDS, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The requisition key: one employer plus one normalized title. Two rows sharing
 * it inside the merge window are the same opening seen twice, whatever their
 * apply URLs say.
 *
 * Deliberately company-scoped rather than global: one employer's eleven
 * per-city "Data Analyst (Phoenix)" listings collapse to one, which is
 * correct, while two different employers hiring a "Data Analyst" do not.
 */
/** What else a caller knows about a posting, for the requisition key. */
export interface RequisitionContext {
  employmentType?: string | null;
  compMin?: number | null;
  compMax?: number | null;
  descriptionHtml?: string | null;
}

/**
 * The contingent part of the key. The title's work-mode words are stripped
 * from the key so "Data Analyst (Contract)" and "Data Analyst - Remote" still
 * match; without a bucket, a contract req and a full-time req with the same
 * title at one employer would merge.
 *
 * The bucket comes from the posting's own contingent evidence (title and
 * body, the same test the include net uses), which both copies of one
 * requisition share, rather than the adapter's employment type, which some
 * sources fill and others never do (so a board copy and its aggregator mirror
 * would stop merging). It is omitted when there is no evidence.
 */
function employmentBucket(title: string, descriptionHtml?: string | null): string {
  return hasContingentEvidence(title, { descriptionHtml }) ? "ct" : "";
}

/**
 * The end client a staffing posting names in its body ("our client, Acme,"),
 * slugged, or null. Deliberately literal: only a capitalised name right after
 * the phrase, and never a description ("a global technology leader") or
 * Peregrine's own "the end client is not named" note.
 */
export function endClientName(descriptionHtml?: string | null): string | null {
  const text = (descriptionHtml ?? "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ");
  const match =
    /\b(?:[Oo]ur client|[Oo]n behalf of(?: our client)?|[Cc]lient:)\s*,?\s*([A-Z][A-Za-z0-9&'.-]+(?:\s+[A-Z][A-Za-z0-9&'.-]+){0,3})/.exec(
      text,
    );
  if (!match) return null;
  const name = match[1].replace(/[.,]+$/, "");
  const first = name.split(/\s+/)[0].toLowerCase();
  if (CLIENT_NAME_STOPWORDS.has(first)) return null;
  return normalizeCompanyName(name) || null;
}

const CLIENT_NAME_STOPWORDS = new Set([
  "a", "an", "the", "our", "this", "we", "is", "client", "global", "leading", "large", "major",
  "fortune", "top", "well", "world", "premier", "national", "international", "prestigious",
]);

/** A staffing firm's own requisition number in the title: "[AB-17756]", "JP-006293451", "- 160032". */
function staffingReqNumber(title: string): string | null {
  const bracketed = /\[([A-Z]{1,4}-?\d{3,})\]/i.exec(title)?.[1];
  if (bracketed) return bracketed.toLowerCase();
  const prefixed = /\b([A-Z]{2,4}-\d{4,})\b/.exec(title)?.[1];
  if (prefixed) return prefixed.toLowerCase();
  const trailing = /(?:^|\s[-–|#]\s?)(\d{5,})\s*$/.exec(title)?.[1];
  return trailing ?? null;
}

/** Weekly hours stated in the body ("20-30 hours per week"), for the intermediary key. */
function statedWeeklyHours(descriptionHtml?: string | null): string | null {
  const text = (descriptionHtml ?? "").replace(/<[^>]+>/g, " ");
  const match = /\b(\d{1,2})\s*(?:(?:-|to|–)\s*(\d{1,2})\s*)?hours?\s*(?:per|a|\/)\s*week\b/i.exec(text);
  return match ? (match[2] ? `${match[1]}-${match[2]}` : match[1]) : null;
}

export function requisitionKey(
  companyName: string,
  title: string,
  context: RequisitionContext = {},
): string {
  const company = normalizeCompanyName(companyName);
  const normalized = normalizeReqTitle(title, companyName);
  if (!company || !normalized) return "";
  const bucket = employmentBucket(title, context.descriptionHtml);
  const base = `${company}::${normalized.replace(/\s+/g, "-")}${bucket ? `::${bucket}` : ""}`;

  if (!INTERMEDIARY_EMPLOYERS.has(company) && !INTERMEDIARY_EMPLOYERS.has(strictCompanyKey(companyName)))
    return base;

  // An intermediary is not the hiring organisation, so company plus title
  // would merge two clients' openings. It keys on what identifies ONE
  // client's req, in this order:
  //  1. the end client the body names, with the title: the one identity a
  //     firm's own board copy (often with no requisition number) and an
  //     aggregator mirror (which may carry "[AB-17756]") share;
  //  2. the firm's own requisition number in the title, which links the
  //     mirrors of one requisition to each other;
  //  3. the posted pay and stated hours together, which two clients' reqs
  //     rarely share.
  // With none of them it still stands down, since a false merge hides a real
  // opening.
  const client = endClientName(context.descriptionHtml);
  if (client && client !== company) return `${base}::client-${client}`;
  const reqNumber = staffingReqNumber(title);
  if (reqNumber) return `${company}::req-${reqNumber}`;
  const pay =
    context.compMin != null || context.compMax != null
      ? `${Math.round(context.compMin ?? 0)}-${Math.round(context.compMax ?? 0)}`
      : null;
  const hours = statedWeeklyHours(context.descriptionHtml);
  if (pay && hours) return `${base}::pay-${pay}::hrs-${hours}`;
  return "";
}

/**
 * Employers that are intermediaries rather than the hiring organisation:
 * large general staffing firms whose postings rarely name the end client. For
 * these, "company plus title" is NOT a requisition identity: two different
 * clients hiring a Data Analyst through one staffing firm are two
 * requisitions that would look identical, and collapsing them would silently
 * lose one.
 *
 * Their postings still dedupe on the apply-URL fingerprint, which is the right
 * granularity when the employer is unknown. This set exists so the coarser key
 * knows to stand down. Keys are normalized company names.
 */
export const INTERMEDIARY_EMPLOYERS = new Set([
  "roberthalf",
  "teksystems",
  "kforce",
  "lhh",
  "insightglobal",
  "randstad",
  "adecco",
  "kellyservices",
  "kelly",
  "manpower",
  "manpowergroup",
  "experis",
  "apexsystems",
  "collabera",
  "hays",
  "aerotek",
  "allegisgroup",
]);

/**
 * The line recorded on a newly-discovered company row for one of these, so the
 * scoring model has the context to classify the organisation from the
 * posting rather than treating the staffing firm as the employer. A staffing
 * firm is not on the default blocklist: a single-client placement can be a
 * real seat.
 *
 * Remote Rocketship is deliberately NOT an intermediary here: it is a
 * meta-aggregator that reports the real employer and links straight at the
 * employer's own ATS, so its postings resolve to real companies.
 */
export function staffingPlacementNote(name: string): string | null {
  if (!INTERMEDIARY_EMPLOYERS.has(normalizeCompanyName(name))) return null;
  return (
    `Staffing firm: postings from ${name} place a candidate with an end client ` +
    `that the source board usually does not name. Classify the organisation ` +
    `from the posting itself (one named client team is staffing_single_client; ` +
    `rotating client work is staffing_multi_client).`
  );
}

/** Default merge window: the same req seen again inside seven days is a duplicate. */
export const DEFAULT_DEDUPE_WINDOW_DAYS = 7;

// ---------------------------------------------------------------------------
// Company blocklist
// ---------------------------------------------------------------------------

export const companyBlocklistSchema = z.object({
  /** Employer names. Compared on the strict key, so entries should be exact. */
  names: z.array(z.string().min(1)),
  /** Registrable-domain suffixes, e.g. "upwork.com". */
  domains: z.array(z.string().min(1)),
  /**
   * Employer TYPES recognised from the name alone, as case-insensitive regex
   * sources, each with the reason the digest's suppressed line counts it
   * under. Empty by default; add patterns for organisation types that are
   * never wanted (for example `{"pattern": "\\buniversity\\b", "reason":
   * "university"}`).
   *
   * Keep them narrow. A name pattern cannot see what a company does, and a
   * false positive here hides a real job forever; anything a pattern misses
   * still falls through to the model's organisation gate.
   */
  patterns: z
    .array(z.object({ pattern: z.string().min(1), reason: z.string().min(1) }))
    .default([]),
});

export type CompanyBlocklist = z.infer<typeof companyBlocklistSchema>;

/**
 * Employer-type patterns shipped by default: none. Which organisation types
 * are unwanted is the user's call (blocklist.json); see the schema above.
 */
export const EMPLOYER_TYPE_PATTERNS: CompanyBlocklist["patterns"] = [];

/**
 * The default blocklist: only obvious non-employers, freelance and gig
 * marketplaces where a "posting" is a gig listing rather than a seat at the
 * hiring organisation. Applied deterministically before enrichment so this
 * volume never reaches the model, and its domains are pushed into paid feed
 * queries so it is never bought. Everything else (agencies, staffing firms,
 * employer types) is left to the user's blocklist and the model's
 * organisation gate.
 */
export const DEFAULT_COMPANY_BLOCKLIST: CompanyBlocklist = {
  names: ["upwork", "fiverr", "freelancer", "toptal", "peopleperhour", "guru", "jobgether"],
  domains: [
    "upwork.com",
    "fiverr.com",
    "freelancer.com",
    "toptal.com",
    "peopleperhour.com",
    "guru.com",
    "jobgether.com",
    // The Braintrust talent marketplace, by domain only: braintrust.dev is an
    // unrelated company.
    "usebraintrust.com",
  ],
  patterns: EMPLOYER_TYPE_PATTERNS,
};

function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/**
 * Whether an employer is blocked. Name matching is on the strict key, so
 * "Upwork, Inc." and "Upwork" both hit while "Upwork Media LLC" does not.
 * Domain matching is by registrable-domain suffix.
 */
export function isBlockedCompany(
  employer: { name: string; website?: string | null },
  blocklist: CompanyBlocklist,
): boolean {
  return blockedCompanyReason(employer, blocklist) !== null;
}

/**
 * Why an employer is blocked, or null. The reason is what the digest's
 * suppressed line counts under, so the user can see which rule is doing the
 * work.
 */
export function blockedCompanyReason(
  employer: { name: string; website?: string | null },
  blocklist: CompanyBlocklist,
): string | null {
  if (blockedByList(employer, blocklist)) return "blocked employer";
  const name = employer.name.toLowerCase().replace(/\s+/g, " ").trim();
  for (const entry of blocklist.patterns ?? []) {
    try {
      if (new RegExp(entry.pattern, "i").test(name)) return entry.reason;
    } catch {
      // An invalid user-edited pattern must not sink a poll.
    }
  }
  return null;
}

function blockedByList(
  employer: { name: string; website?: string | null },
  blocklist: CompanyBlocklist,
): boolean {
  // Strict key, not the suffix-stripped one. A blocklist false positive hides a
  // real job forever and silently, so this side of the system wants precision;
  // company RESOLUTION, where a near-miss costs only a duplicate row, is the
  // side that wants recall and uses `companyKeyCandidates`.
  const keys = new Set(
    [strictCompanyKey(employer.name), taglineStrippedKey(employer.name)].filter(Boolean),
  );
  if (blocklist.names.some((entry) => keys.has(strictCompanyKey(entry)))) return true;
  if (employer.website) {
    try {
      const host = new URL(employer.website).hostname.toLowerCase().replace(/^www\./, "");
      if (blocklist.domains.some((domain) => hostMatches(host, domain))) return true;
    } catch {
      // Unparseable website is not a match.
    }
  }
  return false;
}
