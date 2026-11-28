import { and, eq, sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import {
  companies,
  feedSources,
  jobs,
  type FeedSourceRecord,
  type JobRecord,
} from "@/db/schema";
import { ensureFeedAdaptersRegistered, getFeedAdapter } from "@/adapters/index";
import type { FeedAdapter, FeedCompanyIdentity, FeedCursor, FeedQuery } from "@/adapters/types";
import {
  canonicalJobPostingDraftSchema,
  DEFAULT_SENIORITY_POLICY,
  type FilterPolicy,
  type SeniorityPolicy,
} from "./types";
import { fingerprintDraft } from "./fingerprint";
import { titlePrescreen, type ContingentContext } from "./filter";
import {
  normalizeCompanyName,
  companyKeyCandidates,
  companyDomainKey,
  staffingPlacementNote,
  strictCompanyKey,
  isBlockedCompany,
  DEFAULT_COMPANY_BLOCKLIST,
  type CompanyBlocklist,
} from "./identity";
import { atsTenantFromUrl, ATS_VENDOR_NAMES, employerNameFromTenant } from "./apply-url";
import { isDueAt } from "./cadence";
import { hasTitleTargeting, managedFeedQuery } from "./targeting";

/**
 * Feed orchestration (DESIGN-V2 §5). The feeds phase of a poll run, mirroring
 * the boards phase but for aggregated sources. Provider-blind past ingestion:
 * a feed posting is normalized, title-prescreened, resolved to a company row
 * (matched or created as 'discovered'), fingerprinted, and upserted — after
 * which it flows through the identical normalize → filter → enrich → route
 * path as a board job (runPoll processes the returned newJobs). No feed-
 * specific logic downstream of ingestion (§3).
 *
 * What each source asks for comes from the filter policy (core/targeting.ts):
 * a managed row's query is regenerated from the live policy before every
 * fetch, so a policy edit reaches every source on the next poll.
 *
 * Per-source try/catch with failure backoff (the §2.4 isolation principle,
 * extended): one feed's breakage never touches boards or other feeds.
 */

const INSERT_CHUNK = 40;

// ---------------------------------------------------------------------------
// Due selection
// ---------------------------------------------------------------------------

export async function selectDueFeedSources(now: Date): Promise<FeedSourceRecord[]> {
  const db = getDb();
  const enabled = await db
    .select()
    .from(feedSources)
    .where(eq(feedSources.enabled, true))
    .orderBy(sql`${feedSources.lastFetchedAt} asc nulls first`);
  return enabled.filter((s) =>
    isDueAt(s.intervalMinutes, s.consecutiveFailures, s.lastFetchedAt, now),
  );
}

// ---------------------------------------------------------------------------
// Title prescreen (§5.3) — drop off-target postings BEFORE any DB write
// ---------------------------------------------------------------------------

/**
 * Same title logic as the full filter (`titleMatches`): keep a posting only
 * if it matches an include term and no hardExclude term. Feeds are a
 * firehose; storing their off-target postings has zero product value and real
 * cost. The full filter still runs after insert (this is an optimization).
 */
export function prescreenTitle(
  title: string,
  policy: FilterPolicy,
  context: ContingentContext = {},
): boolean {
  // Keep only postings whose title would survive the filter's title gate —
  // identical logic to the live pipeline's prescreen (one source of truth).
  return titlePrescreen(title, policy, context) === null;
}

// ---------------------------------------------------------------------------
// Company resolution (§5.2) — the discovery mechanism
// ---------------------------------------------------------------------------

interface CompanyMatch {
  id: string;
  /**
   * The company is polled by a board now (status active) or was and is paused
   * (status paused) — so its jobs already arrive (and dedup) via the board.
   * A feed posting for it is a cross-source duplicate that a proxy-URL feed's
   * fingerprint can't catch, so the orchestrator skips it (see pollFeedSource).
   * resolve_failed / discovered (unpromoted) companies are NOT board-covered:
   * nothing polls them, so a feed posting fills a real gap and is ingested.
   */
  boardCovered: boolean;
}

export interface CompanyIndex {
  byAtsHint: Map<string, IndexedMatch>; // `${atsType}:${atsSlug}` → match
  /** Registrable domain → match. Tried BEFORE the loose name key (§ identity.ts). */
  byDomain: Map<string, IndexedMatch>;
  byNameKey: Map<string, IndexedMatch>; // normalizeCompanyName(name) → match
  /** Names whose strict key is registered, so a loose match can be recognised. */
  strictKeys: Set<string>;
}

export interface IndexedMatch extends CompanyMatch {
  origin: string;
  /** The row's own registrable domain, when one is known. */
  domain: string | null;
}

function isBoardCovered(status: string): boolean {
  return status === "active" || status === "paused";
}

async function buildCompanyIndex(): Promise<CompanyIndex> {
  const db = getDb();
  const rows = await db
    .select({
      id: companies.id,
      name: companies.name,
      careersUrl: companies.careersUrl,
      website: companies.website,
      atsType: companies.atsType,
      atsSlug: companies.atsSlug,
      status: companies.status,
      origin: companies.origin,
    })
    .from(companies);
  // Watchlist rows first. Every map below is first-write-wins, so without
  // this order, when a watchlist row and a discovered twin share a domain
  // ("Arctic Wolf" and "Arctic Wolf Networks", both arcticwolf.com), which of
  // them received the posting (and so whether the watchlist row's notes
  // reached the model) would depend on storage order.
  rows.sort((a, b) => Number(a.origin !== "watchlist") - Number(b.origin !== "watchlist"));
  const byAtsHint = new Map<string, IndexedMatch>();
  const byDomain = new Map<string, IndexedMatch>();
  const byNameKey = new Map<string, IndexedMatch>();
  const strictKeys = new Set<string>();
  for (const r of rows) {
    const domain = companyDomainKey(r.website) ?? companyDomainKey(r.careersUrl);
    const match: IndexedMatch = {
      id: r.id,
      boardCovered: isBoardCovered(r.status),
      origin: r.origin,
      domain,
    };
    if (r.atsType && r.atsType !== "unknown" && r.atsSlug) {
      const hint = `${r.atsType}:${r.atsSlug}`;
      if (!byAtsHint.has(hint)) byAtsHint.set(hint, match);
    }
    // Indexed under every candidate key (the strict legacy key AND the wider
    // suffix-stripped one), so a feed row saying "Arctic Wolf Networks"
    // resolves to the watchlist row "Arctic Wolf" instead of spawning a
    // duplicate discovered company whose notes are empty.
    if (domain && !byDomain.has(domain)) byDomain.set(domain, match);
    strictKeys.add(strictCompanyKey(r.name));
    for (const key of companyKeyCandidates(r.name)) {
      if (key && !byNameKey.has(key)) byNameKey.set(key, match);
    }
  }
  return { byAtsHint, byDomain, byNameKey, strictKeys };
}

/**
 * The ATS host is never the employer. Aggregators report the ATS vendor as the
 * company for tenant-hosted boards (a school's or a nonprofit's postings filed
 * under "Rippling"). When the reported
 * name IS a vendor and the apply URL names a tenant, the tenant wins, and the
 * website is dropped so the company row never stores an ATS host as its
 * careers URL (which would make any later re-resolution re-derive the vendor).
 */
export function repairAtsVendorIdentity(
  identity: FeedCompanyIdentity,
  postingUrl: string,
): FeedCompanyIdentity {
  if (!ATS_VENDOR_NAMES.has(normalizeCompanyName(identity.name))) return identity;
  const tenant = atsTenantFromUrl(postingUrl);
  if (!tenant) return identity;
  return {
    ...identity,
    name: employerNameFromTenant(tenant.tenant),
    website: undefined,
  };
}

function originOf(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

/**
 * Resolve an employer against the in-memory company index, without creating
 * anything. Pure, so the identity rules can be tested without a database.
 * Returns null when the employer is new to us.
 */
export function lookupCompany(
  identity: FeedCompanyIdentity,
  index: CompanyIndex,
): { companyId: string; boardCovered: boolean } | null {
  // A loose (suffix-stripped) name match against a watchlist row. It is a
  // guess, so it is contradicted only by a DIFFERENT known domain: "Mercury
  // Systems" (mrcy.com) never reaches a fintech "Mercury" that has a domain of
  // its own. A watchlist row hosted on an ATS usually has no domain to
  // contradict with, which is how "Veeva Systems" (veeva.com) still reaches
  // the watchlist row "Veeva" (jobs.lever.co/veeva).
  const domain = companyDomainKey(identity.website);
  const looseWatchlistHit = (): IndexedMatch | null => {
    for (const nameKey of companyKeyCandidates(identity.name)) {
      const hit = index.byNameKey.get(nameKey);
      if (!hit || hit.origin !== "watchlist") continue;
      if (domain && hit.domain && hit.domain !== domain) continue;
      return hit;
    }
    return null;
  };

  // Domain before the loose name key: the employer's own domain is the one
  // identity signal that is not a guess. But a domain hit on a DISCOVERED row
  // yields to a watchlist row the name also reaches, so an old twin cannot
  // keep capturing the employer the user actually curated.
  if (domain) {
    const hit = index.byDomain.get(domain);
    if (hit) {
      const curated = hit.origin === "watchlist" ? null : looseWatchlistHit();
      // A name-only match never triggers the board-covered drop: if the guess
      // is wrong, dropping would hide a real job silently, while ingesting
      // costs at most one requisition-level duplicate.
      if (curated) return { companyId: curated.id, boardCovered: false };
      return { companyId: hit.id, boardCovered: hit.boardCovered };
    }
  }

  const strict = strictCompanyKey(identity.name);
  const exact = index.byNameKey.get(strict);
  const loose = looseWatchlistHit();
  if (exact && (!domain || !exact.domain || exact.domain === domain)) {
    // An exact hit on a discovered twin still yields to the watchlist row.
    if (exact.origin !== "watchlist" && loose && loose.id !== exact.id)
      return { companyId: loose.id, boardCovered: false };
    return { companyId: exact.id, boardCovered: exact.boardCovered };
  }
  if (loose) return { companyId: loose.id, boardCovered: false };
  if (!domain) {
    for (const nameKey of companyKeyCandidates(identity.name)) {
      const hit = index.byNameKey.get(nameKey);
      if (hit) return { companyId: hit.id, boardCovered: false };
    }
  }

  return null;
}

/**
 * Resolve a feed posting's employer to a company id, in order (§5.2):
 *   1. ATS-hint match (atsType + atsSlug)
 *   2. normalized-name match
 *   3. create a 'discovered' company (never polled until promoted)
 * Mutates the in-memory index so repeated postings in one batch resolve to the
 * same (possibly just-created) row.
 */
async function resolveFeedCompany(
  rawIdentity: FeedCompanyIdentity,
  adapterId: string,
  postingUrl: string,
  now: Date,
  index: CompanyIndex,
): Promise<{ companyId: string; created: boolean; boardCovered: boolean }> {
  const identity = repairAtsVendorIdentity(rawIdentity, postingUrl);
  if (identity.atsHint) {
    const hit = index.byAtsHint.get(`${identity.atsHint.atsType}:${identity.atsHint.atsSlug}`);
    if (hit) return { companyId: hit.id, created: false, boardCovered: hit.boardCovered };
  }

  const found = lookupCompany(identity, index);
  if (found) return { companyId: found.companyId, created: false, boardCovered: found.boardCovered };

  const db = getDb();
  const careersUrl = identity.website ?? originOf(postingUrl) ?? postingUrl;
  // atsType column accepts "unknown"; the adapter's AtsType does not, so let
  // the union infer rather than annotating.
  const atsType = identity.atsHint?.atsType ?? "unknown";
  const [created] = await db
    .insert(companies)
    .values({
      name: identity.name,
      careersUrl,
      atsType,
      atsSlug: identity.atsHint?.atsSlug ?? null,
      website: identity.website ?? null,
      status: "discovered",
      origin: "discovered",
      discoveredVia: adapterId,
      firstDiscoveredAt: now,
      notes: staffingPlacementNote(identity.name),
    })
    .returning({ id: companies.id });

  // A just-created discovered company is never board-covered (nothing polls it
  // until a user promotes it), so its further postings this batch ingest.
  const createdDomain = companyDomainKey(identity.website) ?? companyDomainKey(careersUrl);
  const match: IndexedMatch = {
    id: created.id,
    boardCovered: false,
    origin: "discovered",
    domain: createdDomain,
  };
  if (identity.atsHint) {
    index.byAtsHint.set(`${identity.atsHint.atsType}:${identity.atsHint.atsSlug}`, match);
  }
  if (createdDomain && !index.byDomain.has(createdDomain)) index.byDomain.set(createdDomain, match);
  index.strictKeys.add(strictCompanyKey(identity.name));
  for (const key of companyKeyCandidates(identity.name)) {
    if (key && !index.byNameKey.has(key)) index.byNameKey.set(key, match);
  }
  return { companyId: created.id, created: true, boardCovered: false };
}

// ---------------------------------------------------------------------------
// Per-source poll
// ---------------------------------------------------------------------------

export interface FeedPollResult {
  postingsSeen: number;
  prescreenDropped: number;
  /** Postings dropped because the employer is on the blocklist. */
  blockedDropped: number;
  /** Postings skipped because they belong to a board-polled watchlist company. */
  boardDeduped: number;
  discoveredCompanies: number;
  jobsNew: number;
  newJobs: JobRecord[];
  nextCursor: FeedCursor;
  warnings: string[];
}

export async function pollFeedSource(
  source: FeedSourceRecord,
  adapter: FeedAdapter,
  policy: FilterPolicy,
  now: Date,
  seniorityPolicy: SeniorityPolicy = DEFAULT_SENIORITY_POLICY,
  blocklist: CompanyBlocklist = DEFAULT_COMPANY_BLOCKLIST,
): Promise<FeedPollResult> {
  const db = getDb();
  const result: FeedPollResult = {
    postingsSeen: 0,
    prescreenDropped: 0,
    blockedDropped: 0,
    boardDeduped: 0,
    discoveredCompanies: 0,
    jobsNew: 0,
    newJobs: [],
    nextCursor: source.cursor ?? {},
    warnings: [],
  };

  // A targetWatchlist feed populates its company_name_or from the live set of
  // watchlist companies we can't board-poll (resolve_failed). If that set is
  // empty, skip the fetch entirely — never fall through to a broad general query.
  let effectiveQuery = source.query;
  if (source.query.targetWatchlist) {
    const targets = await db
      .select({ name: companies.name })
      .from(companies)
      .where(and(eq(companies.origin, "watchlist"), eq(companies.status, "resolve_failed")));
    const names = targets
      .map((t) => t.name)
      .filter(Boolean)
      .slice(0, 100);
    if (names.length === 0) return result;
    effectiveQuery = { ...source.query, companyNames: names };
  }

  const { postings, nextCursor } = await adapter.fetchNew(
    effectiveQuery,
    source.cursor ?? null,
    {
      filterPolicy: policy,
      seniorityPolicy,
      // A blocked employer's posting would be bought and then dropped, so the
      // blocklist's domains go into the query instead.
      blockedDomains: [...new Set(blocklist.domains ?? [])],
    },
  );
  result.postingsSeen = postings.length;
  result.nextCursor = nextCursor;

  const index = await buildCompanyIndex();
  const fingerprintsInBatch = new Set<string>();
  const toInsert: Array<{
    fingerprint: string;
    companyId: string;
    draft: ReturnType<typeof canonicalJobPostingDraftSchema.parse>;
  }> = [];

  for (const raw of postings) {
    try {
      const posting = adapter.normalize(raw);

      // Prescreen BEFORE resolving/creating any company or job (§5.3): a
      // non-matching posting must not spawn a discovered company.
      if (
        !prescreenTitle(posting.draft.title, policy, {
          employmentType: posting.draft.employmentType,
          descriptionHtml: posting.draft.descriptionHtml,
        })
      ) {
        result.prescreenDropped += 1;
        continue;
      }

      // Blocked-employer drop, BEFORE company resolution: a blocked employer
      // must neither spawn a discovered company nor spend an enrichment call.
      // The check runs on the repaired identity so an ATS-vendor
      // misattribution cannot smuggle a blocked employer through.
      if (
        isBlockedCompany(
          repairAtsVendorIdentity(posting.company, posting.draft.applyUrl),
          blocklist,
        )
      ) {
        result.blockedDropped += 1;
        continue;
      }

      const { companyId, created, boardCovered } = await resolveFeedCompany(
        posting.company,
        adapter.id,
        posting.draft.applyUrl,
        now,
        index,
      );
      // Board-covered skip (§5.2): a posting that resolves to an actively-
      // board-polled watchlist company is a cross-source duplicate the board
      // already owns. Proxy-URL feeds (Jobicy/RemoteOK) can't dedup it via the
      // fingerprint (they expose their own URL, not the source ATS URL), so we
      // drop it here. Feeds are DISCOVERY (unlisted/unpolled employers) — never
      // a second copy of board coverage. resolve_failed/discovered → ingested.
      if (boardCovered) {
        result.boardDeduped += 1;
        continue;
      }
      if (created) result.discoveredCompanies += 1;

      const draft = canonicalJobPostingDraftSchema.parse({
        ...posting.draft,
        companyRef: companyId,
      });
      const fingerprint = fingerprintDraft(draft);
      if (fingerprintsInBatch.has(fingerprint)) continue;
      fingerprintsInBatch.add(fingerprint);
      toInsert.push({ fingerprint, companyId, draft });
    } catch (error) {
      result.warnings.push(
        `posting skipped: ${error instanceof Error ? error.message.slice(0, 160) : error}`,
      );
    }
  }

  // Upsert by fingerprint (ON CONFLICT DO NOTHING). Two dedup layers now guard
  // the watchlist: (1) the board-covered skip above drops postings for polled
  // companies BEFORE insert (the only thing that works for proxy-URL feeds);
  // (2) this fingerprint collision still catches re-ingests and any feed that
  // DOES expose the source ATS URL (TheirStack/hiring.cafe — §2.5, §5.2). No
  // closed detection for feed jobs — they age out (§5.4).
  for (let i = 0; i < toInsert.length; i += INSERT_CHUNK) {
    const chunk = toInsert.slice(i, i + INSERT_CHUNK);
    const inserted = await db
      .insert(jobs)
      .values(
        chunk.map(({ fingerprint, companyId, draft }) => ({
          fingerprint,
          companyId,
          source: draft.source,
          title: draft.title,
          locations: draft.locations,
          workplaceType: draft.workplaceType,
          employmentType: draft.employmentType,
          compMin: draft.compMin,
          compMax: draft.compMax,
          compCurrency: draft.compCurrency,
          compPeriod: draft.compPeriod ?? null,
          descriptionHtml: draft.descriptionHtml,
          applyUrl: draft.applyUrl,
          postedAt: draft.postedAt ? new Date(draft.postedAt) : null,
          postedAtPrecision: draft.postedAtPrecision ?? null,
          raw: draft.raw,
        })),
      )
      .onConflictDoNothing({ target: jobs.fingerprint })
      .returning();
    result.newJobs.push(...inserted);
    result.jobsNew += inserted.length;
  }

  return result;
}

// ---------------------------------------------------------------------------
// Run orchestration (the feeds phase)
// ---------------------------------------------------------------------------

export interface RunFeedsOptions {
  policy: FilterPolicy;
  seniorityPolicy?: SeniorityPolicy;
  /** Deterministic employer blocklist, applied before company resolution. */
  blocklist?: CompanyBlocklist;
  now: Date;
  /** Absolute Date.now() deadline; remaining due feeds skip to the next tick (§5.1). */
  deadlineMs: number;
}

export interface RunFeedsSummary {
  feedsDue: number;
  feedsPolled: number;
  jobsSeenFeed: number;
  jobsNewFeed: number;
  discoveredCompanies: number;
  /** New feed jobs for runPoll to push through normalize → filter → enrich. */
  newJobs: JobRecord[];
  /** Feed-source id carried in the companyId slot, prefixed "feed:" (§4.2). */
  errors: Array<{ companyId: string; message: string }>;
}

/** Adapters that bill per posting returned; only these are recorded in the credit ledger. */
const PAID_FEED_KINDS = new Set(["theirstack"]);

/**
 * Why a due source is not fetched this cycle, or null to fetch it. Pure.
 * A paid source with no title targeting would buy the whole firehose, and a
 * managed source with none has nothing to ask for (the policy names no
 * titles yet); a page-reading board with no pages has nothing to read.
 */
export function feedSkipReason(source: Pick<FeedSourceRecord, "kind" | "query">): string | null {
  const query = source.query ?? ({ titles: [] } as FeedQuery);
  if ((PAID_FEED_KINDS.has(source.kind) || query.managed) && !hasTitleTargeting(query)) return "no_titles_configured";
  if (source.kind === "remoterocketship" && !(query.pages?.length ?? 0)) return "no_pages_configured";
  return null;
}

/**
 * The query a source runs with: a managed row's query regenerated from the
 * live policy, or a hand-edited row's stored query unchanged. Pure.
 */
export function effectiveFeedQuery(source: Pick<FeedSourceRecord, "kind" | "query">, policy: FilterPolicy): FeedQuery {
  if (!source.query?.managed) return source.query;
  return managedFeedQuery(source.kind, policy, source.query) ?? source.query;
}

export async function runFeeds(options: RunFeedsOptions): Promise<RunFeedsSummary> {
  ensureFeedAdaptersRegistered();
  const db = getDb();
  const summary: RunFeedsSummary = {
    feedsDue: 0,
    feedsPolled: 0,
    jobsSeenFeed: 0,
    jobsNewFeed: 0,
    discoveredCompanies: 0,
    newJobs: [],
    errors: [],
  };

  const due = await selectDueFeedSources(options.now);
  summary.feedsDue = due.length;

  for (const stored of due) {
    if (Date.now() > options.deadlineMs) break; // budget consumed — next tick

    // A managed row follows the live policy. The regenerated query is written
    // back so the dashboard shows what is actually asked for.
    const query = effectiveFeedQuery(stored, options.policy);
    if (JSON.stringify(query) !== JSON.stringify(stored.query)) {
      await db.update(feedSources).set({ query }).where(eq(feedSources.id, stored.id));
    }
    const source: FeedSourceRecord = { ...stored, query };

    const adapter = getFeedAdapter(source.kind);
    if (!adapter) {
      console.warn(`feed source ${source.kind}: no adapter registered — skipped`);
      continue;
    }
    // Not configured (e.g. missing API key) → soft-skip: no call, no error, no
    // failure counter. This is how a key-less feed "degrades cleanly" (§8).
    if (adapter.ready && !adapter.ready()) {
      console.log(
        JSON.stringify({ at: "pollFeed", kind: source.kind, skipped: "not_configured" }),
      );
      continue;
    }
    const skipped = feedSkipReason(source);
    if (skipped) {
      console.log(JSON.stringify({ at: "pollFeed", kind: source.kind, source: source.displayName, skipped }));
      continue;
    }

    const fetchedAt = new Date();
    try {
      const r = await pollFeedSource(
        source,
        adapter,
        options.policy,
        options.now,
        options.seniorityPolicy ?? DEFAULT_SENIORITY_POLICY,
        options.blocklist ?? DEFAULT_COMPANY_BLOCKLIST,
      );
      summary.feedsPolled += 1;
      summary.jobsSeenFeed += r.postingsSeen;
      summary.jobsNewFeed += r.jobsNew;
      summary.discoveredCompanies += r.discoveredCompanies;
      summary.newJobs.push(...r.newJobs);

      await db
        .update(feedSources)
        .set({
          cursor: r.nextCursor,
          lastFetchedAt: fetchedAt,
          lastSuccessAt: fetchedAt,
          consecutiveFailures: 0,
        })
        .where(eq(feedSources.id, source.id));

      // One credit per posting RETURNED, which is every posting seen: the
      // prescreen runs after purchase. Only paid adapters are recorded.
      if (PAID_FEED_KINDS.has(source.kind)) {
        const { recordFeedCredits } = await import("./settings");
        await recordFeedCredits(source.id, r.postingsSeen, fetchedAt).catch((error) =>
          console.error(`credit ledger write failed: ${error instanceof Error ? error.message : error}`),
        );
      }

      console.log(
        JSON.stringify({
          at: "pollFeed",
          kind: source.kind,
          source: source.displayName,
          sourceId: source.id,
          seen: r.postingsSeen,
          dropped: r.prescreenDropped,
          blockedDropped: r.blockedDropped,
          boardDeduped: r.boardDeduped,
          new: r.jobsNew,
          discovered: r.discoveredCompanies,
          warnings: r.warnings.length,
        }),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      summary.errors.push({ companyId: `feed:${source.id}`, message: message.slice(0, 300) });
      await db
        .update(feedSources)
        .set({
          lastFetchedAt: fetchedAt,
          consecutiveFailures: sql`${feedSources.consecutiveFailures} + 1`,
        })
        .where(eq(feedSources.id, source.id));
      console.error(
        JSON.stringify({ at: "pollFeed", kind: source.kind, error: message.slice(0, 300) }),
      );
    }
  }

  return summary;
}

// ---------------------------------------------------------------------------
// Seeding and policy sync
// ---------------------------------------------------------------------------

export const THEIRSTACK_GENERAL_DISPLAY_NAME = "TheirStack";
export const THEIRSTACK_WATCHLIST_DISPLAY_NAME = "TheirStack — Watchlist";
export const JOBICY_DISPLAY_NAME = "Jobicy";
export const HIRINGCAFE_DISPLAY_NAME = "hiring.cafe";
export const REMOTE_ROCKETSHIP_DISPLAY_NAME = "Remote Rocketship";

export interface FeedSeed {
  kind: string;
  displayName: string;
  intervalMinutes: number;
  /** Spend and schedule fields; the targeting fields come from the policy. */
  base: Partial<FeedQuery>;
  /** Whether the row starts enabled, given what is configured. */
  enabled: (context: { hasTheirStackKey: boolean; query: FeedQuery }) => boolean;
}

/**
 * The sources a fresh install gets, every one a managed row whose targeting
 * follows the filter policy:
 *
 *  - TheirStack, general discovery: 1 credit per posting returned, so it is
 *    enabled only with THEIRSTACK_API_KEY. Polled 4-hourly: the
 *    discovered_at cursor spans the gap so nothing is missed, and fewer
 *    cycles means fewer credits.
 *  - TheirStack, watchlist target: the same titles at the watchlist
 *    companies no board adapter can poll (resolve_failed), filled live at
 *    fetch time. Enabled only with the key.
 *  - Jobicy: a free, no-auth, sanctioned public API of remote jobs. Enabled.
 *  - hiring.cafe: unofficial and access-gated (DESIGN-V2 §8). Always seeded
 *    disabled; a user enables it consciously once access is confirmed.
 *  - Remote Rocketship: a free remote board read from category pages the
 *    policy names (`sourcing.remoteRocketshipPages`). Enabled only once pages
 *    are configured.
 */
export const FEED_SEEDS: FeedSeed[] = [
  {
    kind: "theirstack",
    displayName: THEIRSTACK_GENERAL_DISPLAY_NAME,
    intervalMinutes: 240,
    base: { titles: [], creditBudget: 15, maxAgeDays: 2, onsiteBackfill: false },
    enabled: ({ hasTheirStackKey }) => hasTheirStackKey,
  },
  {
    kind: "theirstack",
    displayName: THEIRSTACK_WATCHLIST_DISPLAY_NAME,
    intervalMinutes: 360,
    base: { titles: [], targetWatchlist: true, creditBudget: 10, maxAgeDays: 3 },
    enabled: ({ hasTheirStackKey }) => hasTheirStackKey,
  },
  {
    kind: "jobicy",
    displayName: JOBICY_DISPLAY_NAME,
    intervalMinutes: 240,
    base: { titles: [], maxAgeDays: 2 },
    enabled: () => true,
  },
  {
    kind: "hiringcafe",
    displayName: HIRINGCAFE_DISPLAY_NAME,
    intervalMinutes: 240,
    base: { titles: [], maxAgeDays: 2 },
    enabled: () => false,
  },
  {
    kind: "remoterocketship",
    displayName: REMOTE_ROCKETSHIP_DISPLAY_NAME,
    intervalMinutes: 240,
    base: { titles: [], maxAgeDays: 3 },
    enabled: ({ query }) => (query.pages?.length ?? 0) > 0,
  },
];

/** The managed query a seed starts with, for this policy. Pure. */
export function seedQuery(seed: FeedSeed, policy: FilterPolicy): FeedQuery {
  return managedFeedQuery(seed.kind, policy, seed.base) ?? { titles: [], ...seed.base };
}

/**
 * Seed the default feed sources (idempotent, keyed on display name). An
 * existing row keeps its own interval, enabled flag and query.
 */
export async function seedFeedSources(policy?: FilterPolicy): Promise<{ seeded: string[] }> {
  const db = getDb();
  const { getEnv } = await import("@/env");
  const effectivePolicy = policy ?? (await (await import("./settings")).getFilterPolicy());
  const hasTheirStackKey = Boolean(getEnv().THEIRSTACK_API_KEY);
  const present = new Set(
    (await db.select({ displayName: feedSources.displayName }).from(feedSources)).map((row) => row.displayName),
  );
  const seeded: string[] = [];
  for (const seed of FEED_SEEDS) {
    if (present.has(seed.displayName)) continue;
    const query = seedQuery(seed, effectivePolicy);
    await db.insert(feedSources).values({
      kind: seed.kind,
      displayName: seed.displayName,
      enabled: seed.enabled({ hasTheirStackKey, query }),
      intervalMinutes: seed.intervalMinutes,
      query,
    });
    seeded.push(seed.displayName);
  }
  return { seeded };
}

/**
 * What a policy sync does to one row, or null to leave it alone. Pure.
 * Hand-edited (unmanaged) rows are never touched. A Remote Rocketship row is
 * enabled when its pages go from none to some, and disabled when they go back
 * to none; otherwise the enabled flag is the user's.
 */
export function planFeedSync(
  row: Pick<FeedSourceRecord, "kind" | "query" | "enabled">,
  policy: FilterPolicy,
): { query: FeedQuery; enabled: boolean } | null {
  if (!row.query?.managed) return null;
  const query = managedFeedQuery(row.kind, policy, row.query);
  if (!query) return null;
  let enabled = row.enabled;
  if (row.kind === "remoterocketship") {
    const had = (row.query.pages?.length ?? 0) > 0;
    const has = (query.pages?.length ?? 0) > 0;
    if (!had && has) enabled = true;
    if (had && !has) enabled = false;
  }
  if (JSON.stringify(query) === JSON.stringify(row.query) && enabled === row.enabled) return null;
  return { query, enabled };
}

/**
 * Regenerate every managed feed row's targeting from the filter policy
 * (idempotent; spend, schedule and cursor fields are kept). Run after the
 * policy changes; runFeeds also regenerates at poll time, so a missed sync
 * only delays what the dashboard shows. Returns the display names updated.
 */
export async function syncFeedQueriesFromPolicy(policy?: FilterPolicy): Promise<{ updated: string[] }> {
  const db = getDb();
  const effectivePolicy = policy ?? (await (await import("./settings")).getFilterPolicy());
  const rows = await db
    .select({
      id: feedSources.id,
      kind: feedSources.kind,
      displayName: feedSources.displayName,
      enabled: feedSources.enabled,
      query: feedSources.query,
    })
    .from(feedSources);
  const updated: string[] = [];
  for (const row of rows) {
    const plan = planFeedSync(row, effectivePolicy);
    if (!plan) continue;
    await db.update(feedSources).set(plan).where(eq(feedSources.id, row.id));
    updated.push(row.displayName);
  }
  return { updated };
}
