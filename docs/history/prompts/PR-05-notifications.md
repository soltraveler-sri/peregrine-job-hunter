> **Historical design document from the original build; may not match the current code.**

# PR-5 — Notifications: instant Slack alerts + daily digest

Read `DESIGN.md` §9. PR-1..4 merged. Requires `SLACK_WEBHOOK_URL` configured (operator provides; use a private channel in their workspace; during the smoke loop a test channel webhook is fine).

## Scope

1. **Slack sender** (`/src/notify/slack.ts` + `/src/notify/blocks.ts`): Block Kit builders for the instant alert exactly per DESIGN.md §9 (header with score/title/company; context with workplace/eligibility/comp/source/minutes-since-first-seen; rationale section; cover-letter-config section; Apply + Dashboard link buttons). Keep blocks code separated from sending code so the UI (PR-6) can render a preview from the same payload.
2. **Wiring**: replace the PR-4 `route=instant` call site with real sends. On success: insert notifications row, set job status `alerted`. On webhook failure: log payload on the notifications row with an error marker, leave job retriable, surface in health/ops. The (jobId, type) unique constraint is the duplicate-send guarantee — insert the row first (or use it as the gate) so retries and overlapping runs can never double-send.
3. **Digest** (`/src/notify/digest.ts` + `/api/digest` + second Vercel cron, daily): collects `route=digest` jobs not yet digested, one grouped message (score desc), marks them `digested`. Empty digest → send nothing.
4. **Dashboard deep links**: jobs link to `/jobs/{id}` (the page itself is PR-6; the route can 404 gracefully until then — just make the URL shape final now).

## Definition of done

- `npm run smoke:pr5` — live: (1) pick a real enriched job, force-route it instant, assert a real Slack message lands (webhook 200) and the notifications row exists; (2) run the same send path again, assert NO second message (dedup proof); (3) queue 3 jobs for digest, trigger `/api/digest`, assert one combined message and statuses flip; (4) trigger digest again, assert no message. PASS/FAIL printout.
- **End-to-end acceptance**: with the system deployed and cron live, a genuinely new posting on a watched board produces a phone-visible Slack alert within (poll interval + 2 min). Verification approach: temporarily add a tier-A company known to post frequently, or validate by observing the first organic new posting within a day — document which method was used and the observed latency in the PR description.

## Anti-scope

No interactive Slack components (no actions, no modals, no Slack app). No email/SMS channels. No UI pages.

## Guardrails

- Slack messages must degrade gracefully when fields are missing (no comp, enrichment_failed, etc.) — never send a broken block payload; validate against Slack's block constraints (text length limits) before sending.
- All times displayed in the user's local time (make TZ a settings value, default America/Chicago — confirm with operator).
- Webhook URL never logged.
