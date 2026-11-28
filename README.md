# Peregrine

Peregrine watches the job boards of companies you choose, plus a few job feeds, and tells
you about the postings worth your time. Every new posting that passes your title, location
and freshness rules is read by a model against your own profile and scored from 1 to 10.
Strong matches reach Slack within minutes; good ones arrive in a twice-hourly digest; the
rest stay searchable in a local dashboard. It runs on your own machine and, by default,
scores with your Claude Code subscription, so no API key is needed.

## Quick start with Claude Code

```bash
mkdir -p ~/code && cd ~/code
git clone https://github.com/soltraveler-sri/peregrine-job-hunter.git && cd peregrine-job-hunter
claude
```

Clone into a plain folder such as `~/code`: on macOS, privacy protection can stop a
background service from reading `~/Documents`, `~/Desktop`, `~/Downloads` and iCloud Drive.

Then say: **"set up Peregrine"**. Claude Code runs the `peregrine-setup` skill: it checks
the prerequisites, sets up the database, interviews you for your profile and targeting,
connects Slack, runs a first poll and installs the background service. Afterwards, ask it
to "review my matches", "tune Peregrine", "draft a cover letter for <job>" or "check
Peregrine's health".

## How it works

```mermaid
flowchart LR
  S[Scheduler<br/>every 10 min] --> A[Company boards + job feeds]
  A --> N[Normalize + dedupe]
  N --> F[Title, location, freshness<br/>and blocklist rules]
  F -->|passes| E[Model reads the posting:<br/>track, findings, fit score]
  P[(Profile, tracks,<br/>gate policy)] --> E
  E --> G[Gate policy: ceilings<br/>and adjustments]
  G -->|high| I[Instant Slack alert]
  G -->|medium| D[Slack digest]
  G -->|low| Q[Dashboard only]
```

- **Sources.** Company boards on Greenhouse, Lever, Ashby, SmartRecruiters, Breezy and
  Workday (the watchlist), plus feeds: Jobicy (free, on by default), TheirStack (paid,
  optional), Remote Rocketship and hiring.cafe (off until configured; see
  [Other feeds](#other-feeds)).
- **Deterministic filters first.** Titles, excluded titles, location eligibility,
  employment type, posting age, duplicates and blocked employers are decided by rules, so
  no model call is spent on a posting that cannot fit. A company's back catalogue is
  recorded on its first poll but not scored.
- **Gates first, then a score.** For each remaining posting the model records findings of
  fact (remote or not, agency or in-house, people management, travel, pay, your
  dealbreakers, which track it belongs to) and only then a fit score. A deterministic
  policy turns the findings into ceilings, so an on-site role or a dealbreaker cannot be
  argued into a high score. Both numbers are kept, with a written rationale.
- **Routing.** Scores at or above the instant threshold (default 7) alert at once, after a
  second reading; scores at or above the digest threshold (default 4) go into the digest;
  the rest are stored quietly.

## Tracks

A track is a kind of job you are after, with its own description, what makes a role
excellent on it, soft negatives, a priority, alert thresholds and dealbreakers. The default
is a single track, so you never have to design tracks to get started. Define several when
you want different roles judged differently, for example "applied ML" as your priority and
"analytics engineering" as a fallback with a higher alert bar. The model assigns each
posting to one track (or none); Slack groups the digest by track when there is more than
one. Format and examples: [`operator/README.md`](./operator/README.md) and
[`operator/examples/tracks.multi.example.json`](./operator/examples/tracks.multi.example.json).

## Running it

**Local-first is recommended.** The dashboard (`next start`), the scheduler and Postgres
run on your machine:

- `npm run local` runs the dashboard and scheduler as one process (building first if
  needed). Use a terminal tab or tmux.
- `npm run service:install` installs it as a background service that starts at login and
  restarts on failure: a LaunchAgent on macOS (logs in `~/Library/Logs/peregrine*.log`) or
  a systemd user unit on Linux (`journalctl --user -u peregrine`).
  `npm run service:uninstall` removes it.

Why local: scoring runs through the `claude` CLI on your Claude Code subscription, which a
hosted server does not have; and Vercel's free plan runs cron jobs at most once a day,
while Peregrine polls every 10 minutes within your poll window. The dashboard listens on
`127.0.0.1:3000` (set `PORT` to change it) behind a password.

The scheduler sends a poll every 10 minutes, the digest at :05 and :35, and a heartbeat at
03:00 UTC. Polls do work only inside the poll window (default 9:00 to 21:00
America/New_York on weekdays; change it with `npm run schedule -- set --timezone <tz>
--start <h> --end <h>` or in the dashboard's Settings).

## Hosted alternative

Peregrine also runs on Vercel with a hosted Postgres:

1. A Vercel project on a **Pro** plan (the crons in [`vercel.json`](./vercel.json) run
   every 10 minutes and twice an hour; the free plan allows once a day) and a Neon database.
2. Environment variables: `DATABASE_URL`, `DASHBOARD_PASSWORD`, `CRON_SECRET`, plus API
   models for the slots, since there is no `claude` CLI on Vercel:
   `LLM_ENRICHMENT_MODEL` and `LLM_CLASSIFIER_MODEL` set to Anthropic API models (with
   `ANTHROPIC_API_KEY`) or OpenAI models (`gpt-*`, with `OPENAI_API_KEY`).
3. Run `npm run db:migrate`, the seeds and `npm run config:push` from your machine
   against the production `DATABASE_URL`. The build does not migrate.

Vercel Cron sends the `CRON_SECRET` bearer header itself. The cron hours in `vercel.json`
are UTC and tuned for US Eastern: hours `13-23,0-1` UTC run from 9:00 to about 22:00
Eastern in summer (8:00 to about 21:00 in winter). The app still skips polls outside the poll window set in
Settings, so the crons only bound it; edit the hours for another timezone.

## Configuration files

Your configuration lives in `operator/local/` (gitignored); `operator/examples/` holds a
fictional example of each file. The database is the runtime source of truth, and the
dashboard's Settings page edits the same values.

| File | What it controls |
| --- | --- |
| `operator-profile.md` | Who you are, what you want and do not want. The scorer reads it whole. Required. |
| `targeting.json` | Titles to include and exclude, location rules, employment types, alert thresholds, feed options. Required. |
| `tracks.json` | Your tracks (optional; default one). |
| `gate-policy.json` | Dealbreakers, pay floor, what each finding costs (optional; defaults suit a remote search). |
| `scoring-directives.md` | Optional calibration of the score. |
| `blocklist.json` | Employers dropped before any model call (optional; replaces the default list). |

```bash
npm run config:validate   # check the files; never touches the database
npm run config:push       # write them to the database (refuses to overwrite dashboard edits without --force)
npm run config:pull       # write the database values back to files (refuses to overwrite unpushed edits)
```

Every field is documented in [`operator/README.md`](./operator/README.md). Secrets and
connection settings live in `.env.local`; see [`.env.example`](./.env.example).

## Slack

Create an app at [api.slack.com/apps](https://api.slack.com/apps) (From scratch), turn on
**Incoming Webhooks**, add a webhook to a channel, and put its URL in `SLACK_WEBHOOK_URL`
(`npm run env:set -- SLACK_WEBHOOK_URL --clipboard` stores it without printing it).
`npm run doctor -- --slack-test` sends a test message. Instant alerts, the digest and a
daily heartbeat use it. Alternatively, a bot token (`SLACK_BOT_TOKEN`, `chat:write` scope)
posts to a channel id saved in Settings. Without Slack, matches are in the dashboard only.

## TheirStack

[TheirStack](https://theirstack.com) is a job-search API across many boards; Peregrine uses
it to find matching roles at companies outside your watchlist. It bills one credit per
posting returned, and its free plan includes a small monthly allowance (see
[its pricing](https://theirstack.com/en/pricing)). With `THEIRSTACK_API_KEY` set, two feeds
are used: a general search and one for watchlist companies whose boards cannot be polled
directly. `npm run feeds -- list` shows each feed's worst-case credits per month under your
poll window; `npm run feeds -- set theirstack --credit-budget 5 --interval 720` lowers it.
Without a key the TheirStack feeds stay disabled and make no requests.

## Other feeds

- **Remote Rocketship** (free remote board): list the category pages to read in
  `targeting.json` under `sourcing.remoteRocketshipPages`, as paths on remoterocketship.com
  (`"/jobs/<category>/"`, optionally with its filter query string) or full URLs there, then
  `npm run config:push`. The feed turns on when the list goes from empty to non-empty and
  off when it is emptied again.
- **hiring.cafe**: seeded disabled. Turn it on with `npm run feeds -- enable hiringcafe`
  (off again with `disable`). It has no official API, and its adapter has not been verified
  against the live endpoint, which has refused unauthenticated requests; expect fetch
  errors in `npm run feeds -- list` until that is resolved.

## Model usage and cost

| Slot | Default | Used for |
| --- | --- | --- |
| enrichment | `claude-cli:sonnet`, medium effort | scoring each posting that passes the filters |
| classifier | `claude-cli:haiku`, low effort | location questions the rules cannot settle, CSV column mapping, the dashboard's steering router |
| agent | `claude-sonnet-5-5` (API) | the dashboard's multi-step steering requests; needs `ANTHROPIC_API_KEY`, everything else works without it |

`claude-cli:*` models run through the `claude` CLI on your subscription and count against
its usage limits; when a limit is hit, scoring is deferred and retried later. Override any
slot with `LLM_<SLOT>_MODEL` / `LLM_<SLOT>_EFFORT`. Usage is bounded by weekly caps
(default 350 scoring and 400 classifier calls, editable in Settings) and mostly by your
targeting: a model call is made only for postings that pass the deterministic rules, and an
instant candidate is read twice. `npm run poll:once -- --dry-run` gives an estimate of the
scoring calls a poll would make (deterministic rules only, at most 5 boards unless
`--companies all`; feeds are skipped); `npm run jobs -- stats` shows where postings went.

## Manual setup without Claude Code

Prerequisites: Node.js 20.9+, Postgres (local, Docker or Neon), and the `claude` CLI logged
in (or API models, see above).

```bash
npm ci
cp .env.example .env.local                  # then fill DATABASE_URL
npm run env:set -- DASHBOARD_PASSWORD --generate 16
npm run env:set -- CRON_SECRET --generate
npm run db:migrate
npm run db:seed-settings
npm run seed:feeds                          # after THEIRSTACK_API_KEY, if you use it
mkdir -p operator/local && cp operator/examples/* operator/local/   # then rewrite them
npm run config:validate && npm run config:push
npm run seed:watchlist -- fixtures/starter-watchlist.csv   # or your own CSV
npm run doctor
npm run poll:once -- --dry-run
npm run local                               # or: npm run service:install
```

Open http://localhost:3000/login and sign in with `DASHBOARD_PASSWORD`.

Other commands: `npm run jobs -- list|show|status|stats|rescore`, `npm run feeds`,
`npm run poll:once`, `npm run replay` (re-run the filters over stored postings),
`npm run surface:existing` (send a new company's already-open roles to the digest).

## Troubleshooting

Start with `npm run doctor`: each failing line says what to do next.

- **No database / migrations pending**: start Postgres, check `DATABASE_URL`, run
  `npm run db:migrate`.
- **Nothing is scored**: the profile is missing or still a stub, the `claude` CLI is not
  logged in, or a weekly cap is reached. `npm run doctor` shows which.
- **The service runs but scoring is deferred**: a service does not inherit your shell's
  PATH. Reinstall it from a shell where `command -v claude` works, or set `CLAUDE_BIN`.
- **No alerts**: check Slack with `npm run doctor -- --slack-test`, the poll window in
  Settings, and the thresholds in `targeting.json`. `npm run jobs -- stats` shows whether
  postings are being filtered out or scored low.
- **A company is never polled**: its board could not be resolved; retry from the dashboard's
  Watchlist page with the right ATS and slug.
- **After editing `.env.local`**: restart the service (`npm run service:install` again, or
  stop and start `npm run local`).

## Development

```bash
npx tsc --noEmit
npm run lint
npx vitest run        # offline: no database, network or model calls
npm run build
```

`npm run evals:enrichment -- --dry-run` prints the call plan of the scoring eval (a real run
calls models); see [`evals/enrichment/README.md`](./evals/enrichment/README.md).
`npm run evals:steerable` runs the deterministic steering fixtures against a reference
checkout of the Steerable protocol; see [`docs/STEERABLE_CONFORMANCE.md`](./docs/STEERABLE_CONFORMANCE.md).
`npm run smoke:claude-cli` makes one tiny real call through the CLI provider. Design history
is in [`docs/history/`](./docs/history/) and may not match the current code.

## License

[MIT](./LICENSE)
