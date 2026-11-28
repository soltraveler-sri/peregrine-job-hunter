> **Historical design document from the original build; may not match the current code.**
> The build-sprint instructions below refer to files and steps that no longer exist.

# Peregrine handoff — how to run this sprint

## Package contents
- `DESIGN.md` — source of truth. Drop it in the repo root before PR-1; every prompt tells Claude Code to read it first.
- `prompts/PR-01..06` — one Claude Code run each, in order. Each has scope, definition of done, a smoke loop Claude Code can self-verify against, and anti-scope.
- `prompts/watchlist-research-prompt.md` — run separately (Claude research session); produces the watchlist CSV.

## Sequencing & your inputs (the critical path)

| When | You provide |
|---|---|
| Before PR-1 | Create Neon DB via Vercel integration; set `DATABASE_URL`, `ANTHROPIC_API_KEY`, `CRON_SECRET`, `DASHBOARD_PASSWORD` |
| Before PR-3 smoke | Starter watchlist slice (10–20 companies) from the research prompt — append the CSV to the PR-3 prompt or commit it as `fixtures/starter-watchlist.csv` replacement |
| **Before PR-4** | **Fill `/operator/operator-profile.md`** (PR-1 creates the skeleton): background, positioning, portfolio projects, criteria narrative, and the pre-written cover-letter vocabulary (template names, section names, project names). PR-4 hard-stops without it. |
| Before PR-5 | `SLACK_WEBHOOK_URL` (create an incoming webhook to a private channel); confirm your timezone |
| Before PR-5/6 acceptance | Full watchlist CSV (100–300 companies) |
| After PR-4 | Review `npm run eval:enrich` output; tune profile/prompt wording if scores feel off |

Fixtures are NOT your job — PR-2's Step 0 has Claude Code capture live board JSON itself and commit it.

## Working agreement for the runs
- One PR per run; merge before starting the next. If a run wants to exceed its anti-scope, it should stop and say so.
- Every PR description maps changes to DESIGN.md sections and includes its smoke-loop output.
- DESIGN.md changes are allowed but must be explicit, called out in the PR, and justified (live endpoints disagreeing with §5.1 is the expected case).

## After v1 (not now)
Layer 1.5/2 in rough priority: hiring.cafe FeedAdapter (free breadth) → aggregator trial (TheirStack free credits) → Workday adapter for big-co watchlist → interactive Slack app if web-triage friction is real.
