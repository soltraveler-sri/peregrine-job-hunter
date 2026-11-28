# Peregrine: notes for the coding agent

Peregrine watches company job boards and job feeds for one person, scores each new
posting against that person's profile with a model, and sends the good ones to Slack
(instantly, or in a twice-hourly digest). It runs on the user's own machine: a Next.js
dashboard, a local Postgres and a scheduler, with model calls going through the `claude`
CLI on the user's Claude Code subscription. You are probably the agent that sets it up
and drives it for them.

## First run

If `operator/local/` does not exist, or `npm run doctor` reports a FAIL, offer to run the
**peregrine-setup** skill before doing anything else. Do not start polling or install the
service until doctor passes.

## Skills (`.claude/skills/`)

| Skill | Use it when the user wants to |
| --- | --- |
| `peregrine-setup` | install and configure Peregrine from scratch |
| `peregrine-tune` | change what it looks for: profile, targeting, tracks, dealbreakers, thresholds |
| `peregrine-review` | see new and top matches, open one, mark applied or dismissed |
| `peregrine-cover-letter` | draft a cover letter for a job |
| `peregrine-doctor` | find out why something is not working |

Each skill is a menu: check its preconditions, then do the steps that fit.

## Where the configuration lives

- `operator/local/` (gitignored): the user's own files. `operator/examples/` holds a
  fictional example of each; never edit the examples to configure the user's search.
  - `operator-profile.md`: who the candidate is (the scorer reads it whole). Required.
  - `targeting.json`: titles, excluded titles, location, employment types, alert
    thresholds. Required.
  - `tracks.json`: optional job types with their own priorities. Default: one track.
  - `gate-policy.json`: optional dealbreakers, pay floor and what each finding costs.
  - `scoring-directives.md`, `blocklist.json`: optional calibration and blocked employers.
  - `letters/`: cover-letter drafts.
- `.env.local` (gitignored): database URL, secrets, Slack webhook, optional keys.
- The **database is the runtime source of truth**. Edit the files, then
  `npm run config:validate` and `npm run config:push`. The dashboard can edit the same
  settings; `npm run config:pull` brings those edits back into the files. Push refuses to
  overwrite dashboard edits and pull refuses to overwrite unpushed file edits; never pass
  `--force` without telling the user what would be overwritten.
- Formats, and every gate and policy field: `operator/README.md`.
- The poll window and timezone (default 9:00-21:00 America/New_York, weekdays):
  `npm run schedule` / `npm run schedule -- set --timezone <tz> --start <h> --end <h>`.
  The weekly model-call caps are set in the dashboard under Settings.

## Commands

```bash
npm run doctor [-- --json] [-- --slack-test]   # readiness check; exit 1 on a blocking problem
npm run config:validate | config:push | config:pull   # files <-> database (--only, --dry-run, --json)
npm run jobs -- list --since 2d --min-score 6 --json   # also: show <id>, status <id> <s>, stats, reviewed, rescore
npm run feeds -- list                          # feed sources; enable / disable / set
npm run schedule [-- set --timezone <tz> --start 8 --end 20]   # poll window and timezone
npm run poll:once -- --dry-run --companies all # estimate a poll (no writes, model calls or feeds)
npm run poll:once -- --max-scores 5            # one real poll, at most 5 scoring calls
npm run local                                  # dashboard + scheduler in one process
npm run service:install | service:uninstall    # background service (launchd / systemd --user)
npm run db:migrate && npm run db:seed-settings && npm run seed:feeds
npm run seed:watchlist -- <file.csv>           # import companies to watch
```

Development: `npx tsc --noEmit`, `npm run lint`, `npx vitest run`, `npm run build`.

## Safety

- Never commit `operator/local/`, `.env.local` or anything holding the user's data.
- Never paste secrets (webhook URLs, API keys, passwords, the database URL) into a
  prompt, a commit, a log or a chat message. Write them into `.env.local` directly and
  refer to them by name. `npm run doctor` reports presence only.
- `.claude/settings.json` (committed) pre-allows the read-only commands the skills run
  often and denies reading `.env.local` and `.env`; do not read them by other means either.
- Never send an application, a message or a letter anywhere on the user's behalf.
- Ask before anything irreversible: deleting jobs or companies, `--force` pushes or
  pulls, uninstalling the service.

## Cost

Scoring uses the user's Claude Code subscription by default (`claude-cli:sonnet` for
scoring, `claude-cli:haiku` for small classifier calls), so it counts against their plan's
usage limits rather than an API bill. Keep usage modest:

- A model call is made only for a posting that already passed the deterministic title,
  location, freshness and blocklist filters. Tight `targeting.json` titles are the biggest
  lever; `npm run jobs -- stats` shows what the filters let through.
- Weekly caps (dashboard Settings; default 350 scoring and 400 classifier calls) stop
  runaway use; work past a cap waits for the next week or a raised cap.
- Use `poll:once -- --dry-run` before a first real poll, and `--max-scores` to bound one.
- `jobs -- rescore` prints its plan, with the number of model calls, unless given `--yes`.
- Before an action that will make more than a handful of model calls, say how many.
- `CLAUDE_CLI_CONCURRENCY` (default 2) limits parallel CLI calls.

<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

## Disk and repo housekeeping

1. Never commit dependencies or build output. `.gitignore` excludes `node_modules/`,
   `.next/`, build directories, logs and large binaries; if any are tracked, say so.
2. Do not make duplicate copies of the repo; use a branch or `git worktree`.
3. Use npm (the lockfile is `package-lock.json`); do not introduce another package manager.
4. Put scratch and temporary files in the system temp directory, not the project.
5. Do not leave large downloads behind. Tell the user before fetching anything over about
   500 MB, and before any step that will download or generate more than about 1 GB.
6. After a heavy one-off build, remove build directories created only for it, and mention
   anything over about 200 MB left behind.
7. Prefer reproducible installs (`npm ci`).

## Tests and evals that cost money

Unit tests make no model calls. Evals (`npm run evals:enrichment`) and `jobs -- rescore`
do: run the dry run or the smallest sample that answers the question first, say what a
run will cost (in calls, or dollars for API models) before launching anything
non-trivial, and scale up only when the signal needs it.
