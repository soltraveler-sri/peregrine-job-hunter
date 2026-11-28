> **Historical design document from the original build; may not match the current code.**

# PR-3 — Ingest pipeline: orchestration, scheduling, dedup, error isolation

Read `DESIGN.md` §§2, 8, 12. PR-1 and PR-2 merged.

## Scope

1. **Poll orchestrator** (`/src/core/pipeline.ts` + `/api/poll` route):
   - Secured by `CRON_SECRET` (Authorization header). Reject everything else.
   - Select due companies: `status=active`, `lastPolledAt` older than tier interval (A=10min, B=60min), with the backoff multiplier from DESIGN.md §8 applied for `consecutiveFailures ≥ 3`.
   - Process with bounded concurrency (≤8, use a tiny p-limit-style utility). Per-company try/catch: failures update `consecutiveFailures` and the run's error log, never abort the run.
   - Upsert jobs by fingerprint (`ON CONFLICT DO NOTHING`), collect genuinely-new rows.
   - Closed-job detection: fingerprints previously open for this company but absent from this successful fetch → set `closedAt`.
   - For new jobs: run core normalization (rules → capped classifier), then the **rules filter** (title include / hardExclude / softExclude, employment type, location eligibility — per the live filter policy from settings). Persist filter outcome on the job (add a `filterOutcome` field/columns if needed: `passed | hard_excluded | ineligible_location | wrong_type`, plus matched flags like `senior_title`).
   - Jobs that pass are marked ready-for-enrichment (enrichment itself is PR-4 — stub the call site behind an interface that currently no-ops and leaves status `new`).
   - Write a complete `poll_runs` record every run, including LLM call counts.
   - Respect `maxDuration: 300` (set it on the route). If the due set can't finish in budget, process in `lastPolledAt` order and let the next tick pick up the rest — never exceed duration.
2. **Vercel Cron**: `vercel.json` with `*/10 * * * *` → `/api/poll`. Document in the README how CRON_SECRET is configured.
3. **Health upgrades** (§12): lastPollAgeMinutes, last-run error rate, caps remaining now real; `degraded`/`fail` semantics implemented.
4. **Replay tool**: `scripts/replay.ts` — re-run normalization + rules filter over stored raw payloads (all or by company), reporting what changed. No refetching.

## Definition of done

- `npm run smoke:pr3` — live smoke against the real dev database and the starter watchlist (≥6 real companies):
  1. Trigger `/api/poll` (run 1): asserts companies polled, jobs inserted, poll_runs written, zero unhandled errors.
  2. Trigger again immediately (run 2): asserts **zero new jobs inserted** (dedup proof) and that not-yet-due companies were skipped (tier logic proof — the smoke script may temporarily set one company to tier B to verify skipping).
  3. Insert a fake company with a garbage slug → run 3 polls → assert its consecutiveFailures increments while other companies' results are unaffected (error isolation proof).
  4. Prints PASS/FAIL with per-assertion detail.
- Deployed on Vercel with the cron live: two consecutive scheduled production runs visible in poll_runs with sane numbers.
- `/api/health` returns `ok` after a successful run and `degraded` if you manually backdate lastSuccessAt (the smoke script can verify this).

## Anti-scope

No enrichment calls (stub only). No notifications. No UI. No digest cron yet.

## Guardrails

- The poll route must be idempotent and safe under overlapping invocations (use a simple DB advisory lock or a `poll_runs`-based in-progress check; if a run is already in progress, exit cleanly).
- Log structure matters: one structured log line per company outcome; the ops panel (PR-6) will read poll_runs, not logs, but logs are the debugging surface.
- Keep the orchestrator pure enough that `scripts/replay.ts` and the smoke loop can invoke pipeline stages directly without HTTP.
