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
import type { FeedAdapter, FeedCompanyIdentity, FeedCursor } from "@/adapters/types";
import {
  canonicalJobPostingDraftSchema,
  DEFAULT_SENIORITY_POLICY,
  type FilterPolicy,
  type SeniorityPolicy,
} from "./types";
import { fingerprintDraft } from "./fingerprint";
import { titlePrescreen } from "./filter";
import { normalizeCompanyName } from "./watchlist";
import { isDueAt } from "./cadence";

/**
 * Feed orchestration (DESIGN-V2 §5). The feeds phase of a poll run, mirroring
 * the boards phase but for aggregated sources. Provider-blind past ingestion:
 * a feed posting is normalized, title-prescreened, resolved to a company row
 * (matched or created as 'discovered'), fingerprinted, and upserted — after
 * which it flows through the identical normalize → filter → enrich → route
 * path as a board job (runPoll processes the returned newJobs). No feed-
 * specific logic downstream of ingestion (§3).
 *
 * Per-source try/catch with failure backoff (the §2.4 isolation principle,
 * extended): one feed's breakage never touches boards or other feeds.
 */

const INSERT_CHUNK = 40;

/**
 * Default TheirStack title exclusions (job_title_not) — near-miss non-PM roles
 * and product-leadership above senior. "founding product manager" survives (no
 * excluded keyword). Editable in the Ops feed editor.
 *
 * NOTE: configured soft-exclude seniority terms are handled by the adapter,
 * not this list: general discovery excludes them and a dedicated small-company
 * pass fetches them. Adding them here would also suppress that carve-out pass.
 */
export const DEFAULT_THEIRSTACK_TITLE_EXCLUDE = [
  "marketing",
  "designer",
  "design",
  "engineer",
  "developer",
  "data scientist",
  "sales",
  "project manager",
  "program manager",
  "production",
  "director",
  "vp",
  "vice president",
  "head of",
  "chief",
  "principal",
  "staff",
  "group",
];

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
// Title prescreen (§5.3) — drop non-PM postings BEFORE any DB write
// ---------------------------------------------------------------------------

/**
 * Same title logic as the full filter (`titleMatches`): keep a posting only
 * if it matches an include term and no hardExclude term. Feeds are a
 * firehose; storing their non-PM postings has zero product value and real
 * cost. The full filter still runs after insert (this is an optimization).
 */
export function prescreenTitle(title: string, policy: FilterPolicy): boolean {
  // Keep only postings whose title would survive the filter's title gate —
  // identical logic to the live pipeline's prescreen (one source of truth).
  return titlePrescreen(title, policy) === null;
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

interface CompanyIndex {
  byAtsHint: Map<string, CompanyMatch>; // `${atsType}:${atsSlug}` → match
  byNameKey: Map<string, CompanyMatch>; // normalizeCompanyName(name) → match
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
      atsType: companies.atsType,
      atsSlug: companies.atsSlug,
      status: companies.status,
    })
    .from(companies);
  const byAtsHint = new Map<string, CompanyMatch>();
  const byNameKey = new Map<string, CompanyMatch>();
  for (const r of rows) {
    const match: CompanyMatch = { id: r.id, boardCovered: isBoardCovered(r.status) };
    if (r.atsType && r.atsType !== "unknown" && r.atsSlug) {
      byAtsHint.set(`${r.atsType}:${r.atsSlug}`, match);
    }
    const key = normalizeCompanyName(r.name);
    // First write wins — distinct companies with identical normalized names
    // could collide; acceptable at this scale (§5.2 known limitation).
    if (key && !byNameKey.has(key)) byNameKey.set(key, match);
  }
  return { byAtsHint, byNameKey };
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
 * Resolve a feed posting's employer to a company id, in order (§5.2):
 *   1. ATS-hint match (atsType + atsSlug)
 *   2. normalized-name match
 *   3. create a 'discovered' company (never polled until promoted)
 * Mutates the in-memory index so repeated postings in one batch resolve to the
 * same (possibly just-created) row.
 */
async function resolveFeedCompany(
  identity: FeedCompanyIdentity,
  adapterId: string,
  postingUrl: string,
  now: Date,
  index: CompanyIndex,
): Promise<{ companyId: string; created: boolean; boardCovered: boolean }> {
  if (identity.atsHint) {
    const hit = index.byAtsHint.get(`${identity.atsHint.atsType}:${identity.atsHint.atsSlug}`);
    if (hit) return { companyId: hit.id, created: false, boardCovered: hit.boardCovered };
  }

  const nameKey = normalizeCompanyName(identity.name);
  if (nameKey) {
    const hit = index.byNameKey.get(nameKey);
    if (hit) return { companyId: hit.id, created: false, boardCovered: hit.boardCovered };
  }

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
      status: "discovered",
      origin: "discovered",
      discoveredVia: adapterId,
      firstDiscoveredAt: now,
    })
    .returning({ id: companies.id });

  // A just-created discovered company is never board-covered (nothing polls it
  // until a user promotes it), so its further postings this batch ingest.
  const match: CompanyMatch = { id: created.id, boardCovered: false };
  if (identity.atsHint) {
    index.byAtsHint.set(`${identity.atsHint.atsType}:${identity.atsHint.atsSlug}`, match);
  }
  if (nameKey) index.byNameKey.set(nameKey, match);
  return { companyId: created.id, created: true, boardCovered: false };
}

// ---------------------------------------------------------------------------
// Per-source poll
// ---------------------------------------------------------------------------

export interface FeedPollResult {
  postingsSeen: number;
  prescreenDropped: number;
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
): Promise<FeedPollResult> {
  const db = getDb();
  const result: FeedPollResult = {
    postingsSeen: 0,
    prescreenDropped: 0,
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
      if (!prescreenTitle(posting.draft.title, policy)) {
        result.prescreenDropped += 1;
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
          descriptionHtml: draft.descriptionHtml,
          applyUrl: draft.applyUrl,
          postedAt: draft.postedAt ? new Date(draft.postedAt) : null,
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

  for (const source of due) {
    if (Date.now() > options.deadlineMs) break; // budget consumed — next tick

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

    const fetchedAt = new Date();
    try {
      const r = await pollFeedSource(
        source,
        adapter,
        options.policy,
        options.now,
        options.seniorityPolicy ?? DEFAULT_SENIORITY_POLICY,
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

      console.log(
        JSON.stringify({
          at: "pollFeed",
          kind: source.kind,
          seen: r.postingsSeen,
          dropped: r.prescreenDropped,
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
// Seeding
// ---------------------------------------------------------------------------

/**
 * Seed one TheirStack feed source (idempotent). Enabled only if a key is
 * present — without it the source exists (visible/disabled in ops) but is
 * never polled. Query titles snapshot the current filter policy's includes;
 * users can edit them later in the UI (V2-3).
 */
/** Display name for the watchlist-target TheirStack pass (keyed on, not `kind`). */
export const THEIRSTACK_WATCHLIST_DISPLAY_NAME = "TheirStack — Watchlist onsite";

/**
 * Seed the watchlist-target TheirStack pass (idempotent). Reaches user-chosen
 * companies we can't board-poll (resolve_failed) via `company_name_or`, across
 * every workplace type. Its company list is filled live at fetch time (targetWatchlist),
 * so it needs no maintenance as the watchlist changes. Enabled only with a key.
 */
export async function seedTheirStackWatchlistFeedSource(): Promise<{ seeded: boolean }> {
  const db = getDb();
  const { getEnv } = await import("@/env");
  const existing = await db
    .select({ id: feedSources.id })
    .from(feedSources)
    .where(eq(feedSources.displayName, THEIRSTACK_WATCHLIST_DISPLAY_NAME))
    .limit(1);
  if (existing.length > 0) return { seeded: false };

  await db.insert(feedSources).values({
    kind: "theirstack",
    displayName: THEIRSTACK_WATCHLIST_DISPLAY_NAME,
    enabled: Boolean(getEnv().THEIRSTACK_API_KEY),
    intervalMinutes: 360,
    query: {
      titles: ["product manager", "associate product manager", "product owner", "apm"],
      titleExclude: DEFAULT_THEIRSTACK_TITLE_EXCLUDE,
      countryCodes: ["US"],
      targetWatchlist: true,
      creditBudget: 10,
      maxAgeDays: 3,
    },
  });
  return { seeded: true };
}

export async function seedTheirStackFeedSource(): Promise<{ seeded: boolean }> {
  const db = getDb();
  const { getEnv } = await import("@/env");
  const { getFilterPolicy } = await import("./settings");

  const existing = await db
    .select({ id: feedSources.id })
    .from(feedSources)
    .where(eq(feedSources.kind, "theirstack"))
    .limit(1);
  if (existing.length > 0) return { seeded: false };

  const policy = await getFilterPolicy();
  await db.insert(feedSources).values({
    kind: "theirstack",
    displayName: "TheirStack",
    enabled: Boolean(getEnv().THEIRSTACK_API_KEY),
    // Poll 4-hourly: the discovered_at cursor spans the gap so nothing is
    // missed, and fewer cycles means fewer credits (1 credit / job returned).
    intervalMinutes: 240,
    query: {
      titles: policy.title.include,
      // Near-misses + leadership (> senior, except "founding …") we never want
      // to pay a credit to fetch. Founding roles pass (no excluded keyword).
      titleExclude: DEFAULT_THEIRSTACK_TITLE_EXCLUDE,
      countryCodes: ["US"],
      // The tech-company gate: LinkedIn industry V2 ids for software/IT/internet
      // (Software Dev, IT Services, Tech·Info·Internet, Internet Publishing,
      // Computer&Network Security, Data Infra, Mobile SW). Verified 2026-07-06.
      industryIds: [4, 5, 6, 19, 9, 10, 11],
      creditBudget: 15,
      onsiteBackfill: false, // remote + hybrid only; onsite is opt-in
      maxAgeDays: 2,
    },
  });
  return { seeded: true };
}

/**
 * Seed the Jobicy feed source (idempotent), ENABLED by default — it is a free,
 * no-auth, sanctioned public API, so running it incurs no cost and needs no
 * user provisioning (the opposite of TheirStack/hiring.cafe). This is the
 * first live source that reaches beyond the watchlist. Generous 4h interval:
 * Jobicy's inventory turns over slowly and the staleness gate (§5.6) catches
 * anything older than the ingest ceiling, so there is no value in polling hard.
 */
export async function seedJobicyFeedSource(): Promise<{ seeded: boolean }> {
  const db = getDb();
  const { getFilterPolicy } = await import("./settings");

  const existing = await db
    .select({ id: feedSources.id })
    .from(feedSources)
    .where(eq(feedSources.kind, "jobicy"))
    .limit(1);
  if (existing.length > 0) return { seeded: false };

  const policy = await getFilterPolicy();
  await db.insert(feedSources).values({
    kind: "jobicy",
    displayName: "Jobicy",
    enabled: true, // free + no-auth → safe to run by default
    intervalMinutes: 240,
    query: {
      titles: policy.title.include,
      countryCodes: ["US"],
      remote: true,
      maxAgeDays: 2,
    },
  });
  return { seeded: true };
}

/**
 * Seed the hiring.cafe feed source (idempotent), ALWAYS disabled by default
 * (DESIGN-V2 §8): its search endpoint is unofficial and currently gated (401),
 * so a user must consciously enable it in the UI after
 * access is confirmed. Generous interval (≥4h) for politeness when it ever runs.
 */
export async function seedHiringCafeFeedSource(): Promise<{ seeded: boolean }> {
  const db = getDb();
  const { getFilterPolicy } = await import("./settings");

  const existing = await db
    .select({ id: feedSources.id })
    .from(feedSources)
    .where(eq(feedSources.kind, "hiringcafe"))
    .limit(1);
  if (existing.length > 0) return { seeded: false };

  const policy = await getFilterPolicy();
  await db.insert(feedSources).values({
    kind: "hiringcafe",
    displayName: "hiring.cafe",
    enabled: false, // unofficial + gated — never auto-enabled
    intervalMinutes: 240,
    query: {
      titles: policy.title.include,
      countryCodes: ["US"],
      remote: true,
      maxAgeDays: 2,
    },
  });
  return { seeded: true };
}
