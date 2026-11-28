> **Historical design document from the original build; may not match the current code.**
> The original build targeted one person's product-management job search, with an
> Apply Desk and cover-letter tooling that have since been removed. The current code is
> profile-agnostic: see the README and `operator/README.md`.

# Peregrine — System Design (v1)

A personal job-monitoring system that watches a curated list of companies' ATS boards, detects new PM postings within minutes, filters and scores them against the user's criteria, and delivers actionable alerts to Slack. Built to be provider-agnostic at the core so new data sources (additional ATS platforms, paid aggregators) are added as adapters, never as rewrites.

This document is the single source of truth for the v1 implementation. Every PR prompt references it. If a PR prompt and this document conflict, this document wins unless the PR prompt explicitly says it is overriding the design.

> **Layer 2 / v2:** the post-v1 sprint (feeds, discovered companies, additional ATS adapters, backfill) is designed in **[DESIGN-V2.md](./DESIGN-V2.md)**, written after v1 shipped. On Layer-2 matters — including the FeedAdapter interface sketched in §5, which DESIGN-V2 §4.1 supersedes — DESIGN-V2.md wins.

---

## 1. Product definition

**Operator:** a single user running a focused PM job search.

**Job to be done:** "When a company I care about posts a PM role that fits my criteria, put it on my phone within minutes, pre-scored, with a rationale and a cover-letter configuration — so applying takes 5–10 minutes of my time, not 45."

**v1 acceptance bar ("initial functioning state"):**
- 100+ companies onboarded across Greenhouse, Lever, and Ashby
- Tier-A companies polled every 10 minutes; tier-B hourly
- A new posting that passes the rules filter reaches Slack with score + rationale within (poll interval + 2 minutes) of appearing on the board
- Remote/hybrid/location classification ≥95% accurate on a spot-checked sample
- Web dashboard supports watchlist management (with ATS auto-resolution), job inbox with triage states, settings, and an ops panel
- Zero duplicate alerts; one company's failure never affects another's polling

**Explicit non-goals for v1 (anti-scope):**
- No auto-submission of applications. The system stops at "alert + prep." A human submits.
- No Workday/iCIMS/proprietary big-co adapters (deferred to Layer 1.5)
- No aggregator/FeedAdapter implementations (Layer 2 — but the interface is defined now)
- No multi-user support, no auth beyond a single shared secret/basic protection for the dashboard
- No interactive Slack app (one-way webhook only; triage happens in the web UI)
- No model-written resume or cover-letter copy. The model selects from an operator-authored block library, and the system assembles the chosen text deterministically.

---

## 2. Design principles & hard constraints

1. **Provider-agnostic core.** The pipeline, schema, rules engine, enrichment, routing, notifications, and UI never reference a specific ATS. Only adapters do.
2. **Raw payload retention.** Every job stores the original source JSON (`raw`). Normalization bugs are fixed by re-running normalization, never by re-fetching.
3. **Deterministic before probabilistic.** Rules and regex resolve everything they can; LLM calls are a fallback for genuinely ambiguous cases and a scorer for qualified jobs only.
4. **Error isolation.** Each company fetch is independently try/caught. A 404, timeout, or malformed response increments that company's failure counter and never aborts the run.
5. **Budget.** Target near-$0 incremental monthly cost. Hard ceilings enforced in code: max LLM enrichments/day (default 40), max classifier calls/day (default 60). Exceeding a cap routes jobs to the digest with a `cap_exceeded` flag instead of calling the API.
6. **Serverless reality.** All work happens inside Vercel function limits. The poller processes companies with bounded concurrency and must complete within `maxDuration: 300`. Never assume a long-running process.
7. **Politeness.** Respect the sources: conditional requests where supported, exponential backoff per company (pause a company after N consecutive failures), no more than 1 request per company per poll, modest concurrency (≤8).
8. **Human-in-the-loop submit.** By design, not by limitation.

---

## 3. Stack

| Concern | Choice | Notes |
|---|---|---|
| App framework | Next.js (App Router, TypeScript) | Single repo: API routes + dashboard UI |
| Hosting | Vercel (existing Pro plan) | |
| Database | **Neon Postgres** via Vercel integration | `@neondatabase/serverless` driver. Pay-per-use; expected to stay in free tier |
| ORM / migrations | Drizzle ORM + drizzle-kit | Schema as code; migrations committed |
| Scheduling | **Vercel Cron** (Pro plan) | Single cron `*/10 * * * *` hits `/api/poll`; orchestrator decides which companies are due |
| Validation | Zod | Canonical types are Zod schemas; adapters must parse through them |
| LLM | Anthropic API | Haiku (claude-haiku-4-5) for normalization fallback classification; Sonnet (claude-sonnet-4-6) for enrichment/scoring |
| Notifications | Slack incoming webhook | `SLACK_WEBHOOK_URL` env var; Block Kit messages |
| Monitoring | Deep `/api/health` endpoint | Compatible with user's Better Stack setup (see §12) |

**Environment variables:** `DATABASE_URL`, `ANTHROPIC_API_KEY`, `SLACK_WEBHOOK_URL`, `CRON_SECRET` (required on `/api/poll` and other internal routes), `DASHBOARD_PASSWORD` (simple cookie-gate for the UI).

---

## 4. Domain model

### 4.1 Canonical JobPosting (the contract everything depends on)

```ts
// All adapters emit this. Defined as a Zod schema in /src/core/types.ts
{
  fingerprint: string,        // see §4.2
  source: string,             // adapter id, e.g. "greenhouse"
  companyRef: string,         // companies.id
  title: string,
  locations: string[],        // raw location strings as the source provides them
  workplaceType: "remote" | "hybrid" | "onsite" | "unknown",
  employmentType: "full_time" | "part_time" | "contract" | "intern" | "unknown",
  compMin?: number, compMax?: number, compCurrency?: string,
  descriptionHtml: string,
  applyUrl: string,
  postedAt?: string,          // ISO; many sources omit — firstSeenAt is the reliable clock
  raw: unknown                // original source payload, stored verbatim
}
```

### 4.2 Fingerprint (dedup key)

`sha256(canonicalize(applyUrl))` where canonicalize = lowercase host, strip query params and trailing slashes. Fallback when applyUrl is missing/unstable: `sha256(companyRef + "|" + normalize(title) + "|" + normalize(locations.join(",")))`. The fingerprint is the cross-source dedup key — when Layer 2 aggregators arrive, a job already caught via the watchlist must collide here.

### 4.3 Database schema (Drizzle, Postgres)

**companies** — id (uuid), name, careersUrl, atsType (`greenhouse|lever|ashby|unknown`), atsSlug, tier (`A|B`), industryTags (text[]), stage (text, free-form: "seed", "series_a", "growth", "public"...), notes, status (`active|paused|resolve_failed`), lastPolledAt, lastSuccessAt, consecutiveFailures (int, default 0), createdAt.

**jobs** — id, fingerprint (unique), companyId (fk), source, title, locations (jsonb), workplaceType, locationEligibility (`eligible|soft|exceptional_only|ineligible|unknown`), employmentType, compMin/compMax/compCurrency, descriptionHtml, applyUrl, postedAt, firstSeenAt, closedAt (nullable; set when the job disappears from the board), normalizationMethod (`rules|classifier`), status (`new|alerted|digested|applied|dismissed|archived`), statusChangedAt, raw (jsonb), createdAt.

**enrichments** — id, jobId (fk), score (int 1–10), rationale (text), coverLetterConfig (jsonb), flags (jsonb: e.g. `{"exceptional_location": true, "senior_title": true}`), model, tokensIn, tokensOut, createdAt.

**notifications** — id, jobId (fk), channel (`slack`), type (`instant|digest`), sentAt, payload (jsonb). Unique constraint on (jobId, type) — structural guarantee against duplicate alerts.

**poll_runs** — id, startedAt, finishedAt, companiesDue, companiesPolled, jobsSeen, jobsNew, errors (jsonb array of `{companyId, message}`), llmCallsClassifier, llmCallsEnrichment.

**settings** — key (pk), value (jsonb). Holds the filter policy (§7), routing thresholds, caps. Editable from the UI; pipeline reads it every run.

---

## 5. Adapter architecture (the only provider-aware code)

```ts
// /src/adapters/types.ts
interface BoardAdapter {
  id: string;                                   // "greenhouse"
  detect(careersUrl: string): Promise<DetectResult | null>;  // can this adapter serve this company?
  fetchPostings(company: CompanyRecord): Promise<RawPosting[]>; // one request per company
  normalize(raw: RawPosting, company: CompanyRecord): CanonicalJobPostingDraft; // structured-field mapping only
}

interface FeedAdapter {                          // Layer 2 — define now, implement later
  id: string;                                   // "theirstack", "hiringcafe"
  fetchNew(query: FeedQuery, since: Date): Promise<RawPosting[]>;
  normalize(raw: RawPosting): CanonicalJobPostingDraft;
}
```

Adapters register in a registry (`/src/adapters/registry.ts`). The pipeline iterates `companies where status=active and due`, looks up the adapter by `atsType`, and calls it. Adding an ATS = one new file + registry entry. Nothing else changes.

### 5.1 v1 BoardAdapters

| Adapter | Endpoint | Structured workplace data |
|---|---|---|
| greenhouse | `GET https://boards-api.greenhouse.io/v1/boards/{slug}/jobs?content=true` | None reliable — location is free text. Normalization relies on rules/classifier (§6) |
| lever | `GET https://api.lever.co/v0/postings/{slug}?mode=json` | `categories.location`, `workplaceType` field (remote/hybrid/onsite/unspecified) |
| ashby | `POST https://api.ashbyhq.com/posting-api/job-board/{slug}` (also `GET .../job-board/{slug}?includeCompensation=true` variant) | `isRemote` boolean, `location`, `employmentType`, compensation when published |

Implementation note: verify exact request shapes against live boards during implementation (PR-2 captures fixtures first). Treat the table above as a starting map, not gospel — these are public but unversioned-in-practice endpoints.

### 5.2 ATS resolver

Given a company name and/or careers URL, determine `(atsType, atsSlug)`:
1. If the URL itself is an ATS URL (`boards.greenhouse.io/{slug}`, `jobs.lever.co/{slug}`, `jobs.ashbyhq.com/{slug}`), extract directly.
2. Otherwise fetch the careers page HTML and look for embedded ATS references (script tags, iframe sources, apply links pointing at the three ATS domains).
3. Otherwise probe candidate slugs (kebab-cased company name and obvious variants) against each ATS endpoint; a 200 with valid JSON = resolved.
4. Failure → company saved with `status=resolve_failed` for manual review in the UI (manual entry of atsType+atsSlug always possible).

---

## 6. Normalization (rules first, classifier fallback)

Goal: every job ends with a confident `workplaceType` and `locationEligibility`.

**Stage 1 — structured fields** (adapter): Lever `workplaceType` and Ashby `isRemote` map directly.

**Stage 2 — deterministic rules** (core, provider-blind): applied to location strings + title + first ~2KB of description text. Examples: `/remote/i` in location → remote; `Remote – US`, `US Remote`, `Anywhere` patterns; state/city extraction against a US state table; `hybrid` keyword; multiple locations → evaluate each. Each rule outcome carries a confidence; rules resolve an expected ~85% of cases.

**Stage 3 — Haiku classifier fallback**: only when stages 1–2 are inconclusive. Single call, strict JSON output: `{workplaceType, usEligible, states[], confidence}`. Prompt includes title, locations, and trimmed description. Cached permanently on the job row (`normalizationMethod=classifier`). Subject to the daily classifier cap.

**Location eligibility mapping** (from filter policy, §7): the normalized geography maps to one of `eligible | soft | exceptional_only | ineligible`.

---

## 7. Filter policy (operator criteria as config, not code)

Stored in `settings` as JSON; the rules engine interprets it. The shipped value is a documented starter policy, designed to be edited for the operator:

```json
{
  "title": {
    "include": ["product manager", "associate product manager", "apm", "product owner", "pm,"],
    "hardExclude": ["director", "vp", "vice president", "head of", "principal", "group product", "staff product", "chief"],
    "softExclude": ["senior", "sr.", "lead product manager"]
  },
  "location": {
    "remoteUs": "eligible",
    "hybridOrOnsiteStates": { "TX": "eligible", "FL": "eligible", "NC": "eligible", "UT": "soft", "WA": "soft", "NY": "exceptional_only" },
    "otherUs": "ineligible",
    "nonUs": "ineligible"
  },
  "employmentTypes": ["full_time"],
  "routing": { "instantMin": 7, "digestMin": 4, "exceptionalOnlyMin": 9 }
}
```

Semantics:
- `hardExclude` title match → stored, never enriched, never notified.
- `softExclude` match → still enriched, but flagged (`senior_title`) and the enrichment prompt is told to score fit accordingly.
- `exceptional_only` locations (NY): job is enriched, but only alerts instantly if `score ≥ exceptionalOnlyMin`; otherwise digest.
- `soft` locations: alert threshold +1 (i.e., needs ≥8 for instant).
- Title matching is case-insensitive substring/word-boundary matching; keep it simple and readable.

---

## 8. Pipeline (provider-blind; every poll run)

```
1. SELECT due companies (active, lastPolledAt older than tier interval; tier A = 10 min, tier B = 60 min)
2. For each (concurrency ≤ 8, per-company try/catch):
     fetch → normalize (adapter stage) → upsert by fingerprint (ON CONFLICT DO NOTHING)
     → mark missing fingerprints for this company as closed (closedAt = now)
3. For NEW jobs only:
     core normalization (rules → classifier fallback)
     → rules filter (title, employment type, location eligibility)
     → if pass: enrichment (Sonnet) — score, rationale, coverLetterConfig, flags
     → route:  score ≥ instant threshold → Slack alert (instant)
               digestMin ≤ score < instant → queued for daily digest
               below digestMin or filtered → stored silently
4. Write poll_runs record; update company lastPolledAt / failure counters
```

**Backoff:** consecutiveFailures ≥ 3 → company effectively polled at 4× its interval; ≥ 10 → status flagged in ops panel (still retried daily). Any success resets the counter.

**Enrichment prompt contract** (implemented in PR-4): system prompt contains the operator profile block (background, portfolio summary, positioning, criteria — provided as a config file `operator-profile.md` in the repo, editable without code changes). Input: canonical job fields + flags. Output: strict JSON `{score: 1-10, rationale: string (≤60 words), coverLetterConfig: {template: string, sections: string[], projects: string[], angle: string}, flags: string[]}`. Max output tokens ~500. Retry once on JSON parse failure, then store with `score=null` and route to digest with an `enrichment_failed` flag.

**Digest:** a second cron (daily, e.g. 14:00 UTC) hits `/api/digest`, collects digest-queued jobs since the last digest notification, sends one Slack message, marks them `digested`.

---

## 9. Notifications (Slack)

Instant alert — Block Kit, optimized for phone lock-screen scanning:
- Line 1 (header): `{score}/10 — {title} @ {company}`
- Context: workplace type + location eligibility, comp range if present, source, minutes-since-first-seen
- Section: rationale (from enrichment)
- Section: cover letter config summary (template, sections, projects, angle)
- Buttons (link buttons only — no interactivity in v1): **Apply** (applyUrl), **Open in dashboard** (deep link to job page)

Digest: one message, jobs grouped by score descending, each a one-liner with link.

Failure handling: Slack webhook failures are logged to the notifications row (payload retained) and surfaced in ops panel; never crash the run.

---

## 10. Dashboard UI (minimal but real)

Four pages behind a trivial password cookie gate:

1. **Watchlist** — table of companies (name, ATS, tier, status, last success, failures). Add-company flow: paste name/careers URL → resolver runs → confirm result or fix manually. Bulk CSV import (same format as seed script, §11). Edit tier/tags/pause inline.
2. **Inbox** — jobs list, default filter `status in (new, alerted, digested)`, sorted by score desc then firstSeenAt desc. Row: score, title, company, workplace/location, age, status. Job detail: full description, enrichment, raw JSON (collapsible), status actions (`applied`, `dismissed`, `archived`). This doubles as the application tracker.
3. **Settings** — JSON editor (validated against the Zod policy schema) for filter policy + routing thresholds + caps; operator profile text editor.
4. **Ops** — recent poll_runs (duration, jobs seen/new, errors), per-company health (failures, last success), LLM call counts vs daily caps, last digest time.

**Aesthetic direction:** **"Peregrine — the falcon rendered as a stealth instrument"**: a creature of nature fused with low-observable aerospace cues. Dark-first, with graphite surfaces, cool instrument lighting, a single cold "signal" accent used only for live/locked/acquired states, sharp faceted geometry, and telemetry-style mono labels. Engineered type, density over decoration in tables, and no generic SaaS dashboard defaults. The system identity, tokens, mark, and component kit are defined in **`IDENTITY.md`**. (This supersedes the earlier warm-neutral sketch.)

---

## 11. Watchlist seeding

`scripts/seed-watchlist.ts` ingests a CSV: `name,careers_url,tier,industry_tags,stage,notes`. For each row: run resolver → insert company (or `resolve_failed`). Idempotent on name+careersUrl. The operator produces the CSV via a separate research workflow; the system must function with any number of companies ≥ 1 (dev/testing uses a 5–10 company starter list hardcoded in `fixtures/starter-watchlist.csv` — known-good public boards across all three ATS).

---

## 12. Health & ops

`GET /api/health` — deep check returning JSON `{status: "ok"|"degraded"|"fail", checks: {db, lastPollAgeMinutes, lastPollErrors, slackConfigured, anthropicConfigured, capsRemaining}}` with appropriate HTTP status (200/503). Shape should be easy to align with the user's existing standardized health contract across their other apps — keep checks individually named and machine-readable. `degraded` when last successful poll > 3× tier-A interval or error rate in last run > 25%.

---

## 13. Cost model (expected)

| Item | Expected monthly |
|---|---|
| Vercel | $0 incremental (existing Pro plan; cron + functions within plan) |
| Neon | $0 (free tier; this workload is tiny — thousands of small rows) |
| Anthropic API | ~$1–5 (≤60 Haiku classifications + ≤40 Sonnet enrichments daily at caps; realistic load far lower) |
| Slack | $0 |
| **Total** | **~$1–5** |

Layer 2 later adds an aggregator cost decision (e.g. TheirStack from $59/mo vs. free-tier credits vs. hiring.cafe) — explicitly deferred; the FeedAdapter interface is the only Layer 2 commitment made now.

---

## 14. Repo layout

```
/src
  /core        types.ts (Zod schemas), pipeline.ts, rules.ts, normalize.ts, fingerprint.ts
  /adapters    types.ts, registry.ts, greenhouse.ts, lever.ts, ashby.ts, resolver.ts
  /llm         classifier.ts, enrich.ts, caps.ts, prompts/
  /notify      slack.ts, digest.ts, blocks.ts
  /db          schema.ts, client.ts, /migrations
  /app         (Next.js App Router: dashboard pages + /api routes)
/scripts       seed-watchlist.ts, capture-fixtures.ts, replay.ts
/fixtures      {ats}/{company}.json captures, starter-watchlist.csv, fixture-day/ (synthetic pipeline-replay set)
/operator      operator-profile.md (enrichment context), README
DESIGN.md
```

---

## 15. Testing & verification strategy

- **Fixture tests** (fast, offline): adapter normalization tested against committed real JSON captures; rules engine tested against a synthetic "fixture day" of ~30 canonical jobs covering every policy branch (remote, each state tier, NY exception, hard/soft title excludes, comp present/absent, classifier-needed ambiguity).
- **Smoke loop** (real, end-to-end): each PR defines a single command (`npm run smoke:prN`) that exercises the real system against real dependencies and prints PASS/FAIL with reasons — built so Claude Code can iterate autonomously. Smoke loops hit live ATS endpoints for a small known-good board set, the real database (a dev branch/database), and — where the PR includes them — the real Anthropic API and a test Slack channel webhook.
- **Replay**: `scripts/replay.ts` re-runs normalization + rules + routing over stored raw payloads; used to validate policy/rule changes against history without refetching.
