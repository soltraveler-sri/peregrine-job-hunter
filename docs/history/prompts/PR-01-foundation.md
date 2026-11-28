> **Historical design document from the original build; may not match the current code.**

# PR-1 — Foundation: scaffold, schema, canonical types, adapter contracts

Read `DESIGN.md` in full before writing any code. It is the source of truth for this and all subsequent PRs.

## Scope

1. **Scaffold**: Next.js (App Router, TypeScript, Tailwind) project named `peregrine`. ESLint + Prettier. Vitest for tests.
2. **Database**: Neon Postgres via `@neondatabase/serverless` + Drizzle ORM. Implement the full schema from DESIGN.md §4.3 (companies, jobs, enrichments, notifications, poll_runs, settings) in `/src/db/schema.ts`. Generate and commit migrations with drizzle-kit. A `npm run db:migrate` script applies them.
3. **Canonical types**: `/src/core/types.ts` — Zod schemas for CanonicalJobPosting (DESIGN.md §4.1), FilterPolicy (§7), and the enrichment output contract (§8). Export inferred TS types. These schemas are contracts: adapters and the pipeline must parse through them, not cast.
4. **Fingerprint**: `/src/core/fingerprint.ts` implementing §4.2 exactly, with unit tests covering URL canonicalization edge cases (query strings, trailing slashes, case) and the fallback path.
5. **Adapter contracts**: `/src/adapters/types.ts` (BoardAdapter + FeedAdapter interfaces per §5) and `/src/adapters/registry.ts` (typed registry with `getAdapter(atsType)`). No concrete adapters yet.
6. **Settings access**: `/src/core/settings.ts` — read/write the settings table with Zod validation; seed the default filter policy from §7 on first run (`npm run db:seed-settings`).
7. **Seed script**: `scripts/seed-watchlist.ts` per §11 — CSV ingestion, idempotent. The resolver doesn't exist yet, so rows insert with whatever atsType/atsSlug the CSV provides; rows lacking them get `status=resolve_failed`. Include `fixtures/starter-watchlist.csv` with placeholder rows for 6 well-known companies whose public boards span Greenhouse, Lever, and Ashby (2 each) — choose companies you can verify have public boards; PR-2 will validate them live.
8. **Health endpoint**: `/api/health` per §12. Checks implemented so far: db connectivity, settings present, env vars present. Others return `"not_implemented"` (not failures).
9. **Operator profile placeholder**: `/operator/operator-profile.md` with a clearly marked incomplete structure (background, positioning, portfolio projects list, criteria narrative) for the operator to fill before PR-4.

## Definition of done

- `npm run db:migrate && npm run db:seed-settings` succeeds against a fresh Neon database
- `npm test` passes (fingerprint tests, type/schema round-trip tests, settings validation tests)
- `npm run smoke:pr1` — the PR's smoke loop — connects to the real database, applies migrations idempotently, seeds settings, ingests `starter-watchlist.csv`, re-runs ingestion to prove idempotency (zero new rows), hits `/api/health` (via `next dev` started by the script or a route handler invoked directly) and asserts `db: ok`. Prints PASS/FAIL with reasons.
- Vercel project deploys clean (it's fine that the UI is just a stub page).

## Anti-scope

No adapters, no resolver, no polling, no LLM code, no Slack, no dashboard pages beyond a stub. Do not install QStash or any queue. Do not add auth libraries — the dashboard gate comes in PR-6.

## Notes & guardrails

- Read environment from a single `/src/env.ts` with Zod validation; fail fast with clear messages.
- Keep every dependency justified; prefer zero-dependency solutions for small utilities.
- Commit messages and PR description should map changes to DESIGN.md sections.
