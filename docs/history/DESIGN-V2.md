> **Historical design document from the original build; may not match the current code.**
> Written for the original product-management search; the letter workflow it mentions
> has been removed. See the README for the current behaviour.

# Peregrine — System Design v2 ("Layer 2: beyond the watchlist")

v1 watches a curated list of boards. v2 extends the hunt in two directions:
**feeds** (aggregated job sources that surface postings at companies the
operator never listed) and **coverage** (more ATS platforms, so more
watchlist entries are pollable). The watchlist remains the system's
spine — feeds complement it and, critically, **feed it**.

This document is the source of truth for the v2 sprint, the same way
DESIGN.md was for v1. Where the two conflict on Layer-2 matters, this
document wins: it was written after v1 was built and live, and §2 records
exactly where and why it revises the original sketch. DESIGN.md remains
authoritative for everything v1 (pipeline semantics, policy, notifications,
dashboard).

Working agreement (unchanged from v1, it worked): one PR per run, merged
before the next starts; every PR description maps changes to design
sections; every PR ships a smoke loop (`npm run smoke:<name>`) that
exercises the real system and prints PASS/FAIL; for any external endpoint,
**capture live fixtures first and let the live response win** over whatever
this document assumes about payload shapes.

---

## 1. Product definition

**Job to be done (Layer 2):** "When a PM role that fits me appears
*anywhere* — not just at companies I thought to list — surface it through
the same scored-alert pipeline; and when a company I never listed keeps
posting roles that fit, help me notice it and start watching it properly."

**v2 acceptance bar:**
- At least one feed source live, polled on its own cadence, with jobs
  flowing through the identical normalize → filter → enrich → route →
  notify pipeline as board jobs
- A feed posting that duplicates a watchlist posting never produces a
  second job row or a second alert (fingerprint collision, proven in smoke)
- Feed-discovered employers appear as **discovered companies** with a
  one-click promote-to-watchlist flow (resolver-assisted) and a dismiss
- Backfill: jobs that passed the filter while caps were exhausted get
  enriched and routed when headroom returns — no permanently unscored
  passed jobs under steady-state caps
- At least two new ATS platforms pollable (long-tail BoardAdapters),
  converting representative entries in the resolve queue
- Ops page shows feed-source health alongside company health

**Anti-scope for v2** (deliberate, revisit after):
- No interactive Slack app (web triage + the letter flow shipped post-v1;
  add interactivity only if real friction shows up in usage)
- No headless-browser resolver for JS-rendered careers pages (long-tail
  adapters + Workday cover more ground at a fraction of the complexity)
- No letter-copy generation, no auto-submission — unchanged hard lines
- No multi-user; no separation of dev/prod databases (acceptable at
  single-operator scale; revisit if it ever bites)

---

## 2. What v1 taught us — revisions to the original Layer-2 sketch

These are the load-bearing differences between this design and the
pre-build sketch in DESIGN.md §1/§5/§13 and the handoff's "After v1" list.
The implementer should treat the original FeedAdapter interface as
**superseded**.

1. **The v1 `FeedAdapter` interface cannot work as written.**
   `normalize(raw): CanonicalJobPostingDraft` requires `companyRef`
   (a `companies.id`), which feed postings don't have. v2 revises the
   contract (§4.1): feed normalization returns the draft *minus*
   `companyRef` plus a `company` identity object; the pipeline resolves or
   creates the company row, then stamps `companyRef` before fingerprinting.

2. **Feed-discovered employers become first-class "discovered companies".**
   The alternative (nullable `jobs.company_id`) would break inbox joins,
   closed-job detection scoping, and per-company error isolation — all
   load-bearing in v1. Instead, every feed job's employer is resolved to a
   company row: name-match to an existing row, else a new row with
   `origin='discovered'`, `status='discovered'` (never polled). This turns
   the feed into a **watchlist-sourcing engine** — the operator can build
   a target list continuously, and "companies that keep
   posting fitting roles" is the highest-signal prospect list possible.

3. **Enrichment caps must be graceful, not lossy.** v1 routes cap-starved
   jobs to digest with `score=null`, permanently unscored (33 passed jobs
   today include 3 unrouted; 28 jobs sit at eligibility `unknown` from
   classifier cap exhaustion during onboarding day). Feeds add volume, so
   caps *will* bind. v2 adds **backfill** (§6): each poll run spends
   leftover cap headroom on the unscored/unknown backlog and re-routes.
   This is groundwork (PR-V2-1), not an afterthought — feed value depends
   on it.

4. **Feeds must not inherit the boards' ingest-everything model.** Boards
   are small and we want full inventory (closed detection diffs the whole
   board). Feeds are firehoses; we query them pre-scoped (title keywords,
   country/remote) and apply a **title prescreen before insert** so the
   jobs table doesn't fill with garbage. Closed detection does not apply to
   feed jobs (no full snapshots) — they age out instead (§5.4).

5. **Cross-source dedup mostly comes free — by design, and it must be
   proven.** v1's fingerprint is sha256(canonicalized applyUrl); aggregators
   overwhelmingly link to the same ATS posting URLs we already canonicalize.
   When a feed provides only a proxy URL, the fallback fingerprint
   (companyRef + title + locations) still collides *because discovered-
   company resolution name-matches to the existing watchlist row first*
   (§5.2). The PR-V2-2 smoke must demonstrate a real collision: a feed
   result for a watchlist company inserting zero new rows.

6. **Economics are favorable and should be stated, not feared.** Observed
   v1 funnel: 2,439 jobs → 33 passed (1.4%). Observed enrichment cost:
   ~1.4k tokens in / ~220 out ≈ **$0.008/job** (Sonnet 4.6, prompt-cached
   profile). Even 100 enrichments/day ≈ $24/month. The default caps
   (60 classifier / 40 enrichment) stay, but the operator can raise them in
   Settings with eyes open; backfill makes any cap choice safe.

7. **Provider priority reordered by reliability.** The handoff sequenced
   hiring.cafe first ("free breadth"). hiring.cafe has **no official API**
   — its search endpoint is internal/unofficial and can change or be
   gated at any time. TheirStack has a documented API with free trial
   credits. v2 builds the FeedAdapter reference implementation against the
   documented provider first (PR-V2-2), and isolates hiring.cafe in its own
   kill-switched PR (PR-V2-5). Same end state, inverted risk.

---

## 3. v2 architecture at a glance

```
            ┌────────────────────────  cron */10 (unchanged)  ───────────────────────┐
            │                                                                         │
   due BoardAdapters (greenhouse, lever, ashby, +breezy, +smartrecruiters,            │
   +workable, +workday)            due FeedSources (theirstack, hiringcafe)           │
            │                               │                                         │
   fetch board → diff → upsert      fetchNew(query, cursor) → title prescreen         │
   (closed detection)                → resolve company (match | create discovered)    │
            │                               │ → upsert by fingerprint (dedup)         │
            └──────────────┬────────────────┘                                         │
                           ▼                                                          │
            normalization → rules filter → enrichment → routing → notify (v1, as-is)  │
                           ▼                                                          │
            backfill: leftover cap headroom → unscored passed jobs + unknown          │
            eligibility rows → re-enrich / re-classify → re-route                     │
            └─────────────────────────────────────────────────────────────────────────┘

   discovered companies ──(operator: promote → resolver → watchlist | dismiss)──► fleet
```

Everything downstream of ingestion is untouched v1 machinery — that is the
point of the provider-agnostic core, and v2 must keep it that way: **no
feed-specific logic past the ingest step.**

---

## 4. Contracts

### 4.1 FeedAdapter (revised — supersedes adapters/types.ts v1 sketch)

```ts
// /src/adapters/types.ts
export interface FeedCompanyIdentity {
  name: string;                  // employer display name as the feed gives it
  website?: string;              // domain/url if provided (aids dedup + later promotion)
  atsHint?: { atsType: AtsType; atsSlug: string }; // when the feed exposes the source board
}

export interface FeedPosting {
  draft: Omit<CanonicalJobPostingDraft, "companyRef">;
  company: FeedCompanyIdentity;
}

export interface FeedAdapter {
  id: string;                                    // "theirstack", "hiringcafe"
  /** One fetch per due cycle. `cursor` is adapter-defined (last-seen timestamp/id), persisted on feed_sources. */
  fetchNew(query: FeedQuery, cursor: FeedCursor | null): Promise<{ postings: RawPosting[]; nextCursor: FeedCursor }>;
  normalize(raw: RawPosting): FeedPosting;       // Zod-validate internally, never cast
}

export type FeedCursor = Record<string, unknown>; // adapter-private, jsonb-persisted

export interface FeedQuery {
  titles: string[];          // seeded from filterPolicy.title.include
  countryCodes?: string[];   // ["US"]
  remote?: boolean;
  maxAgeDays?: number;       // safety bound when cursor is null (first run)
}
```

`source` on the canonical posting remains the adapter id — inbox filtering
and ops telemetry key off it, unchanged.

### 4.2 Schema changes (Drizzle; one migration per PR that needs one)

**companies** — add:
- `origin` text enum `('watchlist','discovered')` not null default
  `'watchlist'`
- extend status enum values with `'discovered'` and `'ignored'` (text
  column — code-level change; no SQL enum migration). Semantics:
  `discovered` = created from a feed, never polled; `ignored` = operator
  dismissed from the discovery queue (kept so re-discovery doesn't resurface
  it); promote sets `origin` stays `'discovered'`→ keep origin, set
  `status='active'` after resolver succeeds (or `resolve_failed`).
- `discoveredVia` text nullable (feed adapter id), `firstDiscoveredAt`
  timestamptz nullable.

**feed_sources** — new table:
- id uuid pk, kind text (adapter id), displayName text, enabled bool
  default true, intervalMinutes int default 120, query jsonb (FeedQuery),
  cursor jsonb nullable, lastFetchedAt timestamptz, lastSuccessAt
  timestamptz, consecutiveFailures int default 0, createdAt.
- Backoff semantics identical to companies (≥3 failures → 4× interval,
  ≥10 → daily; reuse `effectiveIntervalMinutes` logic — generalize it).

**poll_runs** — add: `feedsDue` int default 0, `feedsPolled` int default 0,
`jobsSeenFeed` int default 0, `jobsNewFeed` int default 0,
`backfilledEnrichments` int default 0, `backfilledClassifications` int
default 0. Feed errors go into the existing `errors` array with the
feed-source id in the `companyId` slot prefixed `feed:` (keeps the shape;
ops rendering distinguishes on the prefix).

**jobs** — no schema change. Feed jobs use existing columns; `closedAt`
stays null for feed jobs (see §5.4 aging).

### 4.3 What must NOT change

- `CanonicalJobPosting` and the fingerprint algorithm (cross-source dedup
  depends on stability — DESIGN.md §4.2)
- The enrichment contract, routing semantics, notification dedup
  (DESIGN.md §7–9)
- The letter workspace/vocabulary contracts (post-v1 PRs #11/#12)

---

## 5. Feed ingestion semantics

### 5.1 Orchestration

`runPoll` gains a feeds phase after the boards phase, same cron, same
overlap guard, same time budget (boards first — the watchlist keeps
priority; feeds skip to next tick if budget is consumed). A due feed source
= enabled, lastFetchedAt older than its effective interval. Per-source
try/catch with failure counters — one feed's breakage never affects boards
or other feeds (the §2.4 isolation principle extended).

### 5.2 Company resolution (the discovery mechanism)

For each feed posting, in order:
1. **ATS hint match**: if the feed exposes the source board
   (atsType+atsSlug), match an existing company on those columns.
2. **Normalized-name match**: lowercase, strip punctuation and common legal
   suffixes (the `candidateSlugs` normalization in resolver.ts is the
   starting point). Known limitation: distinct companies with identical
   normalized names could merge — acceptable at this scale; the operator
   sees company names on every surface.
3. **Create discovered**: insert with `origin='discovered'`,
   `status='discovered'`, `discoveredVia=<adapter id>`, careersUrl =
   website or the posting URL's origin.

Jobs at companies with `status='ignored'` are still ingested and filtered
normally (the operator dismissed the *company prospect*, not its jobs) —
but see §7: the discovery queue hides ignored companies.

### 5.3 Prescreen-before-insert

Feed postings run `titleMatches` against `filterPolicy.title.include`
(plus hardExclude rejection) **before** any DB write. Non-matching feed
postings are dropped and counted (`jobsSeenFeed` vs `jobsNewFeed` in
poll_runs gives the funnel). Rationale: boards are inventory, feeds are a
stream; storing a feed's non-PM postings has zero product value and real
cost. After insert, feed jobs flow through the standard
normalize → filter → enrich path (the full filter still runs — prescreen
is an optimization, not a replacement).

### 5.4 Feed-job lifecycle

No closed detection (no snapshot to diff). Feed jobs age out instead: a
weekly maintenance step (inside the daily digest run — it already has a
cron) sets `closedAt` on feed-sourced jobs whose `firstSeenAt` is older
than 45 days and whose status is still `new`/`digested`. Alerted/applied
jobs are never auto-aged.

### 5.5 Freshness rule for late alerts (backfill interacts here)

A backfilled job that now scores ≥ instant threshold should only
**instant-alert if it is recent enough**; otherwise it routes to digest
regardless of score. Stale "drop everything" pings are worse than none. This
rule lives in routing (`computeRoute` takes an optional freshness input).

> **Superseded by §5.6.** This section originally claimed the gate applies to
> "backfill only — the live path is always fresh by construction." That
> assumption is **false on a company's first poll**: with no prior baseline,
> the fingerprint diff treats the entire back-catalog as new, so months-old
> postings would enrich and instant-alert. §5.6 makes the freshness judgement
> unconditional (live + backfill) and keys it off the posting's effective time,
> not the ingest clock.

### 5.6 Freshness gate (the system's reason to exist is NEW postings)

The product is worthless if it surfaces old jobs. "New" in v1/v2 means "a
fingerprint never seen before", which is correct **in steady state** (a board
is re-diffed every 10–60 min, so a never-seen fingerprint genuinely appeared
within that window) but breaks at every **cold-start boundary**: the first
poll of a newly added or newly promoted company has no baseline, so its whole
back-catalog reads as new. Feeds avoid this (age-bounded query + cursor);
boards did not. The fix is an explicit age judgement, in three parts.

**Effective posting time.** Age is measured from `postedAt` when the source
provides one (Greenhouse `first_published`, Lever `createdAt`, Ashby
`publishedAt`, TheirStack `date_posted` — present on the overwhelming majority
of postings), else `firstSeenAt`. **Exception:** on a company's first
(baseline) poll, `firstSeenAt` is "now" for the entire back-catalog and cannot
be trusted, so a *missing* `postedAt` reads as unknown age → stale. Logic lives
in `src/core/freshness.ts`; thresholds in a `freshnessPolicy` setting
(operator-editable):

- `maxIngestAgeHours` (default 48) — **hard ceiling.** A posting older than
  this is marked `filterOutcome='stale'` **before** the classifier or
  enrichment runs: no model call (protects both finite caps), no notification.
  `stale` is a new terminal `FILTER_OUTCOMES` value (text column — no
  migration).
- `instantMaxAgeHours` (default 24) — a posting past this but within the
  ceiling is still scored, but `computeRoute` can only ever route it to digest,
  never instant.

**Baseline-poll awareness.** `runPoll` flags a company's first successful poll
(`lastSuccessAt === null`) and passes it to `processNewJob`. Result: a freshly
onboarded board grounds its back-catalog silently — only postings whose source
`postedAt` proves them genuinely fresh can alert. This is automatic, so adding
companies (CSV import, discovery promotion) never floods, and **no recurring
cold-start job is needed** — the first poll is self-grounding. A manual "Poll
now" button (§7) just trades cron latency for immediacy; correctness does not
depend on it.

**Backfill respects it too.** Candidate selection excludes anything past the
ingest ceiling (`coalesce(postedAt, firstSeenAt) >= cutoff`), so the backfill
pass never spends a cap on a stale posting, and its instant-freshness gate uses
the same effective time.

**Grounding the existing DB.** Rows ingested before this gate (notably the
original onboarding floods) are cleaned once by `scripts/ground-baseline.ts`
(`npm run ground:baseline [-- --apply]`): a pure, idempotent DB pass that marks
still-un-surfaced (`status='new'`, `route IS NULL`), provably-old, null/`passed`
rows `stale`. No polling, no LLM, no Slack. Run once and done.

**Visibility (confidence the gate holds).** Three read-only surfaces, all from
existing columns — no new schema:

- _User-facing:_ every Slack alert (instant + digest) carries a **"posted ~Nh
  ago"** field from the effective posting time (`postedAt`, else `firstSeenAt`
  marked `(est)`). Ballpark by design — the operator wants the hour/day. So a
  glance confirms each ping is a fresh role.
- _Health:_ the daily check / heartbeat reports **`staleGated`** (postings the
  gate dropped — the gate visibly working) and the **oldest instant alert's
  posting age**, with a regression guard: an instant alert older than the
  instant ceiling (+1h skew margin) raises an orange issue, because the gate
  guarantees that can't happen by construction — so it means the gate was
  bypassed. Surfaced on the Ops page too.
- _Logs:_ each `instantAlert` log line carries `postedAgeMin` / `postedEstimated`.

---

## 6. Backfill (funnel integrity)

At the end of each poll run (boards + feeds done), with the run's time
budget not exhausted:

1. **Enrichment backfill**: while `getUsageToday().enrichment.remaining >
   reserve` (reserve default 5 — tomorrow's live headroom is never fully
   strip-mined), pick unscored passed jobs (`filterOutcome='passed'`,
   `route is null` OR (`route='digest'` and exists enrichment with
   score null and flag cap_exceeded)), **newest first** (actionability),
   re-run the enrichment hook (which re-routes; §5.5 freshness rule
   applies). Replace the placeholder enrichment row rather than appending.
2. **Classification backfill**: while classifier headroom > reserve (5),
   pick jobs with `locationEligibility='unknown'` and
   `normalizationRule like '%classifier_unavailable%'`, newest first,
   re-run `normalizeJob` with the classifier, update normalization columns,
   and re-run the filter (an `unknown→ineligible` flip must retract
   nothing — jobs already alerted stay alerted; but `passed→
   ineligible_location` updates filterOutcome so the inbox reflects truth).

Caps remain the only spend control; backfill makes them order-of-work
controls instead of data-loss controls.

---

## 7. Surfaces (Dashboard)

- **Watchlist page**: new "Discovered" panel (hidden when empty): company,
  via-which-feed, first seen, count of passed jobs, newest fitting title;
  actions: **Promote** (runs resolver → active watchlist row with chosen
  tier; resolver failure → resolve queue as usual) and **Dismiss**
  (status='ignored'). Sorted by passed-job count desc, then recency.
- **Inbox**: source filter gains feed adapters automatically (it keys off
  `jobs.source`); add an `origin` quick-filter (boards | feeds) derived
  from the adapter registry.
- **Ops**: feed sources panel (enabled, interval, last success, failures,
  cursor age) + backfill counters from poll_runs.
- **Settings**: feed query lives on feed_sources rows; v2 exposes
  enable/disable + interval + titles editing in the ops/watchlist UI
  (simple form, not a JSON editor). Caps UI unchanged (already editable).

---

## 8. Provider notes (verify everything against live responses first)

**TheirStack** (PR-V2-2, the reference FeedAdapter)
- Documented REST API, API key auth, free trial credits, then paid
  ($59/mo entry tier as of the v1 handoff — re-verify; this is an
  explicit operator decision gate before sustained use).
- Job search endpoint accepts title keywords, country, posted-age,
  pagination; responses include company name/domain and frequently the
  **direct ATS job URL** — use it for the fingerprint so watchlist dedup
  collides naturally; keep the aggregator URL in `raw`.
- Cursor: `date_posted`/discovery timestamp high-water mark.
- Politeness/budget: one request page per cycle by default (configurable),
  `maxAgeDays: 2` on first run.
- Env: `THEIRSTACK_API_KEY` (optional everywhere; feed disabled without it).

**hiring.cafe** (PR-V2-5, isolated)
- No official API. The site's internal search endpoint returns rich JSON
  incl. ATS source URLs, but it is unofficial: schema-tolerant Zod
  (`.loose()` everywhere), a kill-switch (feed_sources.enabled +
  consecutive-failure backoff), descriptive User-Agent, generous default
  interval (≥4h), and graceful permanent-failure messaging in ops. If the
  endpoint is gated when implementation starts, ship the adapter behind
  `enabled=false` with findings documented in the PR — do not fight
  anti-bot measures.

**Long-tail BoardAdapters** (PR-V2-4): Breezy (`https://{slug}.breezy.hr/json`),
SmartRecruiters (`https://api.smartrecruiters.com/v1/companies/{id}/postings`),
Workable (`https://apply.workable.com/api/v1/widget/accounts/{slug}`) — all
public JSON, no auth, same one-file-plus-registry pattern as v1 adapters,
resolver detect() patterns for their hosted-board URLs. Converts real
resolve-queue entries (Cal.com is Breezy today). Capture fixtures first.

**Workday** (PR-V2-6): `POST {host}/wday/cxs/{tenant}/{site}/jobs` with
`{limit, offset, searchText}` — paginated; descriptions require a second
request per posting (`/job/{path}`) — fetch lazily/cap per cycle for
politeness. Resolver: parse `{tenant}.wd{n}.myworkdayjobs.com/{site}` URLs.
Undocumented-but-stable; fixtures first; expect tenant quirks.

---

## 9. Cost model (v2 expected)

| Item | Expected monthly |
|---|---|
| Vercel / Neon / Slack | $0 (unchanged) |
| Anthropic — classifier | <$1 (Haiku; feed prescreen keeps volume low) |
| Anthropic — enrichment | $5–25 at 20–100/day observed-cost ($0.008/job) |
| TheirStack | $0 during trial credits; **$59/mo decision gate** before sustained use |
| **Total** | **~$5–25/mo** (+$59 if TheirStack adopted after trial) |

---

## 10. PR plan (sequence and rationale)

| PR | Name | Depends on | Why this order |
|---|---|---|---|
| V2-1 | Pipeline groundwork & funnel integrity | — | Everything else builds on the revised contracts, schema, and backfill; ships standalone value (clears today's backlog) |
| V2-2 | TheirStack FeedAdapter + feed orchestration + discovered companies | V2-1 | First feed value via the *documented* provider; proves dedup + discovery end to end |
| V2-3 | Discovery & feed ops UI | V2-2 | Makes the feed operable; Playwright-smoked like PR-6 |
| V2-4 | Long-tail BoardAdapters (Breezy, SmartRecruiters, Workable) | — (parallel-safe after V2-1) | Pure v1-pattern adapters; converts the resolve queue; no feed coupling |
| V2-5 | hiring.cafe FeedAdapter (kill-switched) | V2-2 | Risk isolated after the feed framework is proven |
| V2-6 | Workday BoardAdapter | V2-4 (pattern), else independent | Heaviest adapter (pagination + per-job detail); big-co coverage |

Each PR: smoke loop (`smoke:v2-N` naming), fixtures-first for any new
external endpoint, PR description maps to this document's sections, merge
before next starts.
