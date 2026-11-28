> **Historical design document from the original build; may not match the current code.**

# PR-6 — Dashboard: watchlist, inbox/triage, settings, ops

Read `DESIGN.md` §10 (pages + aesthetic direction) and §12. PR-1..5 merged. This PR completes the v1 acceptance bar (§1).

## Scope

1. **Access gate**: minimal password cookie gate (`DASHBOARD_PASSWORD`) on all dashboard pages; `/api/*` internal routes keep CRON_SECRET. No auth library.
2. **Watchlist page**: company table (name, ATS, tier, status, last success, consecutive failures), inline edit (tier, pause/activate, tags), add-company flow running the resolver with confirm/override, bulk CSV import reusing the seed-script logic, and a resolve_failed review queue with manual atsType/atsSlug entry + re-probe.
3. **Inbox**: filterable job list (status, route, eligibility, company, min score), default view per DESIGN.md §10.2. Job detail page (`/jobs/{id}` — the URL shape PR-5 committed to): description, enrichment (score, rationale, cover-letter config), normalization provenance (method, confidence), collapsible raw JSON, status actions (applied / dismissed / archived) with statusChangedAt tracking. Applied view = the application tracker.
4. **Settings page**: filter-policy editor (JSON with Zod validation + inline errors; show the active policy's human-readable summary), routing thresholds, caps, TZ; operator-profile.md editor (writes to DB-backed override or repo file — choose the simpler reliable path and document it).
5. **Ops page**: recent poll_runs table (duration, due/polled, seen/new, errors expandable), per-company health sorted by failures, LLM usage vs caps (today), last digest time, Slack alert preview rendering (reuse PR-5 block builders) for the most recent alert.
6. **Health**: any remaining `not_implemented` checks completed.

## Definition of done

- `npm run smoke:pr6` — Playwright (or equivalent) flow against a real deployment or `next start`: log in → add a company by careers URL (resolver succeeds) → see it polled (trigger /api/poll) → open a job from the inbox → mark it applied → verify status persists → edit a policy value in settings and verify the pipeline reads it (replay a fixture job and observe the changed outcome). PASS/FAIL printout.
- **v1 acceptance checklist** (DESIGN.md §1) walked through and checked off in the PR description, including the 95% normalization spot-check: sample 40 recent jobs, hand-verify workplaceType/eligibility, report the rate.

## Anti-scope

No charts/analytics, no multi-user, no public pages, no mobile app. Resist dashboard feature creep — this UI exists to manage the watchlist, triage jobs, and observe system health. Nothing else.

## Design guardrails

Follow DESIGN.md §10's aesthetic direction strictly: warm neutrals, single muted earth-tone accent, characterful serif display + clean sans UI type, generous spacing, data-dense tables without decoration. No default-blue Tailwind SaaS look, no gradient hero, no card-grid-for-everything. This is a calm operator console; it should feel like a well-set instrument panel, not a promotional site.
