---
name: peregrine-doctor
description: Check Peregrine's health and fix what can be fixed - run the doctor, explain each failure or warning in plain words, and repair the database, configuration, claude CLI login, Slack, feeds or the background service. Use when the user asks "is Peregrine working?", "why no alerts?", "it's broken", "check Peregrine", "no jobs today", or when another Peregrine skill hits an error.
---

# Diagnose and fix

1. Run `npm run doctor -- --json` and read every check. FAIL blocks; WARN degrades.
2. Explain the result to the user in a few lines: what works, what does not, and what each
   problem means for them (e.g. "no Slack: matches are only in the dashboard").
3. Fix what you can, in this order, re-running doctor after each fix. Ask before anything
   that touches their data or costs model calls.

## Common problems (check which apply; skip the rest)

| Check | Likely cause and fix |
| --- | --- |
| Node.js | Too old: install 20.9+ and `npm ci`. |
| Environment | `.env.local` missing or a value missing or malformed: `npm run env:set -- <KEY> ...` (see peregrine-setup steps 2 and 3); never print values. An empty `KEY=` line counts as unset. |
| Database | Postgres not running (`brew services start postgresql@16`, `docker start peregrine-db`, or `sudo systemctl start postgresql`, which the user runs themselves, e.g. as `! <command>` in Claude Code, since it asks for a password) or a wrong `DATABASE_URL`. |
| Migrations | `npm run db:migrate`. |
| Settings | `npm run db:seed-settings`. |
| Candidate profile / Targeting | Not pushed or still the example: write `operator/local/` files, `npm run config:validate`, `npm run config:push`. |
| Claude Code CLI | Not installed or not logged in: the user runs `claude` and logs in. Not found by the service: set `CLAUDE_BIN` in `.env.local` to the output of `command -v claude`, then reinstall the service. A usage limit shows as deferred scoring in the logs; it resumes by itself after the limit resets. |
| Model slots | An API model is configured without its key: set the key, or remove the `LLM_*_MODEL` override to use the CLI default. The agent-slot warning only affects multi-step steering in the dashboard. |
| Watchlist / Feeds | `npm run seed:watchlist -- <csv>`; `npm run seed:feeds`; `npm run feeds -- list`. |
| Slack | Configure a webhook (peregrine-setup step 9); `npm run doctor -- --slack-test` sends one message. |
| Last poll | None yet: `npm run poll:once -- --dry-run`. Stale while the poll window is open: the service is not running. Outside the window (dashboard Settings) no poll is expected. Errors: a board that moved; the dashboard's Ops page shows which companies fail. |
| Local service | Not running: `npm run local`, or `npm run service:install`. Installed but not answering: read the logs (`~/Library/Logs/peregrine.err.log` on macOS, `journalctl --user -u peregrine -n 100` on Linux); a failed build or a missing `.env.local` value are the usual causes. The service, doctor and app take `PORT` from the shell, else `.env.local`, else 3000; after changing it, reinstall the service. After changing `.env.local`, restart: reinstall, or `launchctl kickstart -k gui/$(id -u)/com.peregrine.app`, or `systemctl --user restart peregrine`. |

## No matches although everything is green

Look before changing anything: `npm run jobs -- stats --since 7d` shows where postings
went. Mostly `title_mismatch` -> the title net is too narrow (peregrine-tune). Mostly
`stale` -> normal on a new install (back catalogues are recorded, not scored). Scored but
all low -> the profile or tracks may describe a different search than the user wants. Few
postings seen at all -> the watchlist is small; offer to research more companies.

Report what you fixed, what is left, and anything only the user can do.
