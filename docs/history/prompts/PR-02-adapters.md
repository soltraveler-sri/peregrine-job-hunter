> **Historical design document from the original build; may not match the current code.**

# PR-2 — Adapters (Greenhouse / Lever / Ashby), ATS resolver, fixtures, normalization

Read `DESIGN.md` §§4–7 before starting. PR-1 must be merged.

## Step 0 — Capture fixtures FIRST (this is a required first step)

Write `scripts/capture-fixtures.ts`: given the starter watchlist (or a hardcoded list of known-good slugs), fetch each company's live board JSON from the real public endpoints (DESIGN.md §5.1) and commit the responses under `/fixtures/{ats}/{slug}.json`. Capture at least 3 boards per ATS, deliberately choosing variety: at least one board with explicit remote roles, one with city-only locations, one with hybrid signals, and (for Ashby) one with published compensation. If an endpoint shape differs from the §5.1 table, the live response wins — update the adapter accordingly and note the discrepancy in the PR description.

These fixtures are the test bed for everything below. All unit tests run offline against them.

## Scope

1. **Greenhouse adapter** (`/src/adapters/greenhouse.ts`): `detect`, `fetchPostings` (one request per company, `content=true`), `normalize` mapping to the canonical draft. Location is free text — pass it through; do not guess workplaceType here (that's core normalization's job). HTML-decode description content.
2. **Lever adapter**: map `workplaceType` (remote/hybrid/onsite/unspecified→unknown) and location categories into the canonical draft.
3. **Ashby adapter**: map `isRemote`, location, employmentType, and compensation (when present) into the canonical draft.
4. **ATS resolver** (`/src/adapters/resolver.ts`) per DESIGN.md §5.2: direct-URL extraction → careers-page HTML inspection → slug probing. Returns `{atsType, atsSlug, confidence, method}` or null. Wire it into the seed script so CSV rows without atsType get resolved automatically.
5. **Core normalization** (`/src/core/normalize.ts`) per §6 stages 2–3:
   - Deterministic rules over locations/title/description: remote patterns, US state extraction (full names + abbreviations), hybrid keywords, multi-location handling. Each result carries `{value, confidence, rule}`.
   - Haiku classifier fallback (`/src/llm/classifier.ts`): strict JSON output, called only when rules are inconclusive; respects the daily classifier cap (`/src/llm/caps.ts` — counts live in poll_runs or a counters table; your choice, but it must survive serverless cold starts, i.e. be DB-backed).
   - Location eligibility mapping from the filter policy (§7).
6. **Fixture tests**: every adapter normalizes its fixtures into valid CanonicalJobPosting (Zod-parsed, no exceptions); rules-based normalization asserts expected workplaceType/eligibility for a hand-labeled subset (label ~25 jobs across the fixtures in a small JSON file; include genuinely ambiguous ones marked as classifier-needed).

## Definition of done

- `npm test` passes offline (no network) using fixtures only
- `npm run smoke:pr2` — live smoke: for 2 boards per ATS (6 total), fetch live, normalize end-to-end (rules + real Haiku calls where needed), and print a table of `company | title | workplaceType | eligibility | method`. PASS requires: all three adapters return ≥1 job, zero Zod failures, classifier used on <40% of jobs, and total classifier calls ≤ 15 for the run.
- Resolver smoke: given 4 inputs (one direct greenhouse URL, one direct lever URL, one plain careers-page URL, one nonsense URL) returns correct resolutions and a clean failure for the nonsense case.

## Anti-scope

No polling/orchestration (PR-3). No enrichment/scoring (PR-4). No Slack (PR-5). No UI (PR-6). Do not implement Workday or any FeedAdapter.

## Guardrails

- One HTTP request per company per fetch. Set a descriptive User-Agent. 10s timeout, no retries inside the adapter (retry policy is the orchestrator's job in PR-3).
- The classifier prompt must demand JSON-only output and be parsed through a Zod schema; one retry on parse failure, then return `unknown` with low confidence.
- Never let a single malformed posting throw the whole board's normalization — skip it, collect it in a warnings array the caller can log.
