---
name: peregrine-setup
description: Set up Peregrine (this job-search repo) from scratch on the user's machine - prerequisites, database, secrets, the candidate profile and targeting interviews, optional tracks and dealbreakers, the watchlist, Slack, optional TheirStack, a first poll and the background service. Use when the user says "set up Peregrine", "set this up for me", "install this", "get it running", or when operator/local/ is missing or `npm run doctor` fails on a fresh clone.
---

# Set up Peregrine

You are setting up a personal job watcher for the user. It runs on their machine and
scores postings with their Claude Code subscription. The human should only do what needs a
human: answer interview questions, type a password or click through a GUI, sign up for
TheirStack if they want it, and approve things. You do the rest.

Treat this as a menu, not a script. Before each step, check whether it is already done
(doctor tells you most of it) and skip what is done or does not fit. Steps 7, 8 (beyond
the starter list), 9 and 10 are optional; never block setup on them. Keep the user oriented:
say which step you are on and roughly how many are left.

Ground rules for the whole session:
- Secrets (database password, webhook URL, API keys) go straight into `.env.local` with
  `npm run env:set`; never echo them, never ask the user to paste them into the chat, and
  never read `.env.local` yourself (`npm run doctor` reports which values are present).
- Never commit `operator/local/` or `.env.local`.
- Write the user's real answers. Never invent experience, employers or numbers for the
  profile; leave a gap and ask instead.
- **Steps marked [user runs]** need a password prompt (`sudo`) or a GUI, which you cannot
  answer. Give the user the exact command and ask them to run it themselves: in Claude
  Code they can type `! <command>` at the prompt, or use their own terminal. Wait for them
  to say it is done, then check the result yourself.

## 1. Install dependencies

Run this first: every `npm run` command and the database snippets below need it.

```bash
npm ci
```

It needs **Node.js 20.9 or newer**. If `npm ci` fails or `node --version` is older or
missing, suggest the LTS from nodejs.org, Homebrew (`brew install node@22`), or their version
manager, then run `npm ci` again.

## 2. Prerequisites and the database

Now `npm run doctor` works; run it to see what is missing.

- **The `claude` CLI, logged in with a subscription**: you are probably running in it, but
  the app spawns it separately. Doctor's "Claude Code CLI" line must say logged in via a
  subscription. If it says another auth method, scoring may bill an API account: tell the
  user and offer `claude` then `/login`.
- **Port 5432**: check it before installing anything: `lsof -i :5432`. If a Postgres is
  already listening, offer to reuse it (create the `peregrine` database there) instead of
  installing another; if something else holds the port, pick another port and use it in
  the URL.
- **Postgres**. Ask which they prefer; suggest local by default. Every snippet below is
  safe to run again: it creates what is missing, sets a fresh password on the role, and
  stores the URL in the same command, so a password is never generated without being
  saved (each shell call starts fresh, so `PW` does not survive between calls).
  - macOS, Homebrew (default): `brew install postgresql@16 && brew services start postgresql@16`,
    then `/opt/homebrew/opt/postgresql@16/bin/createdb peregrine` (Intel Macs:
    `/usr/local/opt/...`; "already exists" is fine). Store the URL (no password):
    `printf 'postgresql://localhost:5432/peregrine' | npm run -s env:set -- DATABASE_URL`.
  - Linux, apt **[user runs]**: `sudo apt install postgresql`. Then, also with sudo, create
    or update the role and the database and store the URL (run from the repo folder):
    ```bash
    PW=$(openssl rand -hex 16) &&
    sudo -u postgres psql -v ON_ERROR_STOP=1 -qc "DO \$\$BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'peregrine') THEN CREATE ROLE peregrine LOGIN; END IF; END\$\$" &&
    printf "ALTER ROLE peregrine WITH LOGIN PASSWORD '%s';\n" "$PW" | sudo -u postgres psql -v ON_ERROR_STOP=1 -q &&
    { sudo -u postgres psql -tAc "SELECT 1 FROM pg_database WHERE datname = 'peregrine'" | grep -q 1 || sudo -u postgres createdb -O peregrine peregrine; } &&
    printf 'postgresql://peregrine:%s@localhost:5432/peregrine' "$PW" | npm run -s env:set -- DATABASE_URL
    ```
    The password goes to psql on stdin, so it never appears in a command line.
  - Docker: Docker Desktop must be installed and running **[user runs: a GUI install]**;
    on Linux, `docker` may need `sudo` or the `docker` group **[user runs]**. The image is
    roughly 150 MB. Then:
    ```bash
    PW=$(openssl rand -hex 16) &&
    { docker start peregrine-db >/dev/null 2>&1 ||
      docker run -d --name peregrine-db --restart unless-stopped -e POSTGRES_PASSWORD="$PW" -e POSTGRES_DB=peregrine -p 5432:5432 -v peregrine-pg:/var/lib/postgresql/data postgres:16 >/dev/null; } &&
    for i in $(seq 1 30); do docker exec peregrine-db pg_isready -U postgres -q && break; sleep 2; done &&
    printf "ALTER ROLE postgres PASSWORD '%s';\n" "$PW" | docker exec -i peregrine-db psql -U postgres -v ON_ERROR_STOP=1 -q &&
    { docker exec peregrine-db psql -U postgres -tAc "SELECT 1 FROM pg_database WHERE datname = 'peregrine'" | grep -q 1 || docker exec peregrine-db createdb -U postgres peregrine; } &&
    printf 'postgresql://postgres:%s@localhost:5432/peregrine' "$PW" | npm run -s env:set -- DATABASE_URL
    ```
    An existing container or volume keeps its data; the `ALTER ROLE` makes the stored
    password match it either way. If the first `psql` fails because the server was still
    starting, run the snippet again.
  - Neon free tier (hosted, nothing to run locally): the user creates a project at
    neon.tech and copies the connection string; then
    `npm run env:set -- DATABASE_URL --clipboard`.

**Storing a value without a clipboard tool.** `--clipboard` uses `pbpaste` on macOS and
`wl-paste`, `xclip` or `xsel` on Linux. Without one, the user stores the value in their
own terminal (it waits for a silent paste, so `! <command>` is not the place for it):
`read -rs V && printf '%s' "$V" | npm run -s env:set -- KEY; unset V`. Or they open
`.env.local` in an editor and paste it after `KEY=` themselves.

## 3. Secrets

```bash
npm run env:set -- DASHBOARD_PASSWORD --generate 16   # creates .env.local from .env.example if needed
npm run env:set -- CRON_SECRET --generate
```
`DATABASE_URL` was stored in step 2. Tell the user the dashboard password is in
`.env.local` (they can open the file to read it).

## 4. Database

```bash
npm run db:migrate
npm run db:seed-settings
```
Hold `npm run seed:feeds` until step 10 is decided (TheirStack feeds start enabled only if
the key exists when they are seeded; `npm run feeds -- enable theirstack` fixes it later).
Run `npm run doctor`: the Node.js, Environment, Claude Code CLI, Database, Migrations and
Settings lines should be ok now. Config files, Candidate profile, Targeting, Watchlist,
Feeds, Slack and Last poll still warn or fail until the steps below fill them in; that is
expected.

## 5. Candidate profile interview -> `operator/local/operator-profile.md`

Ask for a resume first: a pasted text or a file path (PDF, DOCX or text; read it). Then
interview, a few questions at a time, filling gaps the resume leaves:
- background: roles, employers, years, the work they are proudest of, with evidence;
- strengths and what they want to be hired for;
- what they want next: role types, level, scope, company size and stage, industries;
- what they do not want (soft negatives: these lower a fit score);
- hard dealbreakers (save these for step 7);
- location, time zone, remote / hybrid / on-site, travel, work authorization;
- pay expectations and employment types (full-time, contract, part-time).

Write the profile in the structure of `operator/examples/operator-profile.md` (read it
first), in the third person, plainly. Drop the example's version marker comment and the
"FICTIONAL EXAMPLE" banner. Show the draft to the user and revise until they approve it.
Optional: `operator/local/scoring-directives.md` for calibration rules ("a Staff title at a
startup counts as Senior"); skip unless the user has such rules.

## 6. Targeting interview -> `operator/local/targeting.json`

Start from `operator/examples/targeting.json` and its `$comment`; the schema is
`filterPolicySchema` in `src/core/types.ts`. Explain each choice in plain words:
- `title.include`: the title words that let a posting in at all. Nothing else reaches the
  model, so include the real variants ("machine learning engineer", "ml engineer"). An
  empty list admits nothing.
- `title.hardExclude` / `hardExcludePatterns` / `hardExcludeFullTitle`: titles never wanted
  (a candidate who wants no junior roles puts "junior" here).
- Seniority: `softExclude` lists seniority words (e.g. "senior", "staff", "principal").
  A matching title is still scored, flagged `senior_title` so the scorer applies what the
  profile says about level. It also changes paid TheirStack feeds: with the small-company
  carve-out on (the default), their general searches skip those titles and a separate
  search buys them only at small companies. Leave it empty when seniority should not be
  treated specially. `sourcing.excludeLeadership` / `excludeInternships` skip those at
  paid sources.
- Location: `remoteUs`, `hybridOrOnsiteStates` (two-letter state codes), `otherUs`,
  `nonUs`, each `eligible`, `soft` (allowed, instant bar one point higher),
  `exceptional_only` (instant only at `routing.exceptionalOnlyMin`) or `ineligible`.
  `watchlistRelaxOtherUs` (default `false`): set it `true` only if the user would go
  on-site or hybrid anywhere in the US for a company on their own watchlist; it costs a
  scoring call for every such role there. These rules are US-shaped; for a candidate
  outside the US, set `nonUs` to `eligible` or `soft`, set `countryCodes` for paid feeds,
  and state the location in the profile: the scorer judges remoteness relative to it.
- `employmentTypes`: any of `full_time`, `part_time`, `contract`, `intern`.
- Alert thresholds, as the user will experience them: a score at or above
  `routing.instantMin` pings Slack at once; at or above `routing.digestMin` it goes into the
  twice-hourly digest; below that it is kept quietly in the dashboard. Defaults 7 and 4.
- Pay: `sourcing.minSalaryUsd` makes paid feeds skip postings that state less (and those
  that state no pay, so it is usually left unset); the real pay floor is in step 7.
Run `npm run config:validate` and fix every error it lists.

## 7. Tracks, dealbreakers and pay floor (optional)

**Tracks.** Explain: a track is a kind of job the user pursues, with its own description,
priority (1 = most important), what makes a role excellent on it, soft negatives, alert
thresholds and dealbreakers. With one track (the default, `main`), everything the profile
targets is scored the same way. Several tracks help when the user wants different kinds of
roles judged differently, e.g. "applied ML" first and "analytics engineering" as a
fallback. Offer to define two or more; if the user is unsure, keep the single track and
move on. Format: `operator/examples/tracks.multi.example.json` and `operator/README.md`.

**Dealbreakers and pay floor** -> `operator/local/gate-policy.json`. List only what changes
from the defaults (`operator/README.md` has the table). Typical:
- `dealbreakers`: `{ "id": "clearance-required", "description": "...", "effect": "fail" }`
  (or `"cap"` with `"cap": 4` for "allowed but never above 4");
- `payFloor.annualUsd`: postings whose stated top pay is below it are held at `belowFloorCap`;
- `remoteCaps`: a candidate happy to commute sets `"hybrid_or_onsite": null`;
- `leadershipCaps`, `orgTypeCaps`, `findingCaps` for people-management, agencies,
  contract work or extreme hours.
No file means the defaults, which suit a remote-seeking candidate.

## 8. Watchlist

The companies whose own job boards are polled. Start from `fixtures/starter-watchlist.csv`
(ten example tech companies) only if it fits; better, build one for the user:
- Ask for companies they already want to work at.
- Offer to research more with web search: companies that fit the profile (industry,
  stage, size, remote policy), with their careers page URL. Aim for 20-60 to start.
- Write `operator/local/watchlist.csv` with the header
  `name,careers_url,tier,industry_tags,stage,notes,ats_type,ats_slug` (tags separated by
  `;`; `tier` A = checked every 10 min, B = hourly, W = every 4 h; `ats_type`/`ats_slug`
  may be left empty and are then resolved from the careers URL). The scorer reads
  `notes`, so use it only for what should inform a score ("the user knows the team"), or
  leave it empty.
- `npm run seed:watchlist -- operator/local/watchlist.csv`. Companies whose board cannot be
  resolved are listed as `resolve_failed`; the dashboard's Watchlist page can retry them.

## 9. Slack (optional, recommended) [user runs: Slack's web UI]

Walk the human through it:
1. Open https://api.slack.com/apps and click **Create New App**, then **From scratch**.
   Name it "Peregrine", pick the workspace, **Create App**.
2. In the left sidebar, open **Incoming Webhooks** and switch **Activate Incoming
   Webhooks** on.
3. Click **Add New Webhook** (at the bottom), choose a channel (a private one such as
   `#job-alerts` works well; create it first), and click **Allow**.
4. Click **Copy** next to the new Webhook URL (it starts `https://hooks.slack.com/services/`).
Then, with the URL on the clipboard: `npm run env:set -- SLACK_WEBHOOK_URL --clipboard`
(no clipboard tool: see "Storing a value without a clipboard tool" in step 2). Test:
`npm run doctor -- --slack-test` and ask the user whether the message arrived. Restart the
service afterwards if it is already installed.

## 10. TheirStack (optional, paid)

TheirStack is a job-search API that aggregates postings from many boards, used to find
roles at companies not on the watchlist. It bills one credit per posting returned. The free
plan gives a small monthly allowance (350 credits a month at the time of writing; check
https://theirstack.com/en/pricing). The seeded feeds can spend more than that
(`npm run feeds -- list` shows the worst case per month), so on the free plan lower them,
e.g. `npm run feeds -- set theirstack --credit-budget 5 --interval 720`.
If the user wants it: they sign up at theirstack.com **[user runs: web sign-up]**, copy the
API key from their account settings, then `npm run env:set -- THEIRSTACK_API_KEY --clipboard`.
Without it, skip.

Now seed the feeds: `npm run seed:feeds` (and `npm run feeds -- enable theirstack` if the
key was added after an earlier seed).

## 11. Poll window, preview, first poll

**Poll window first.** Peregrine polls only inside a window (default 9:00-21:00
America/New_York, weekdays only). Ask where the user is, when they want alerts, and
whether to poll at weekends too; then
`npm run schedule -- set --timezone <IANA tz> --start <h> --end <h>`, adding
`--weekends on` if they want weekend polling. `npm run schedule` shows the result. Tell the
user that outside the window the scheduler and the service sit idle and start polling
when it opens, so a quiet evening or weekend is not a fault. Postings published while it is
closed are picked up when it reopens if they are younger than the freshness ceiling
(default 72 hours, which covers a normal weekend).

```bash
npm run config:validate
npm run config:push
npm run doctor
npm run poll:once -- --dry-run --companies all
```
The dry run is an **estimate**: it fetches every due watchlist board, applies the
deterministic title, freshness, blocklist, location and employment-type rules under the
same per-company policy a real poll uses, and makes no model calls and no writes. It
skips the feeds (paid feeds would spend credits), reads locations by the rules alone (a
real poll may ask the classifier), and skips the duplicate and body checks, so the real
number can differ. Show the summary: how many postings each board had and roughly how many
would reach the scorer. On a first poll most postings are "too old" (a board's back
catalogue is recorded, not scored); that is expected. Peregrine is a real-time alerter:
only postings under 72 hours old (the default freshness ceiling, in Settings) are scored, so "0 would be scored" on a first run usually
means nothing fresh matched today, not that setup failed. Tell the user so; new postings
are caught from now on. If the counts look wrong (zero title matches everywhere, or
hundreds to score), revisit `targeting.json` before spending anything.

Then a small real run: `npm run poll:once -- --max-scores 5` (it ignores the poll window),
and show the results with `npm run jobs -- list --since 1h` (or `--all` to include
unscored ones). Explain a score or two using `npm run jobs -- show <id>`.

**Current openings (optional).** The first poll records each board's existing roles
without scoring them. To see what is already open at the watchlist companies, offer
`npm run surface:existing`: a dry run that makes no model calls and prints how many roles
would pass to scoring (at most 25 per company, newest first). Tell the user that number:
`npm run surface:existing -- --apply` makes about that many scoring calls, plus a few
classifier calls for locations the rules cannot settle, and stops early if a weekly cap
runs low. The scored roles go to the next digest, never as instant alerts. Run `--apply`
only with their yes.

## 12. Run it continuously

Offer the background service (it starts at login and restarts on failure):
`npm run service:install` (macOS LaunchAgent, logs in `~/Library/Logs/peregrine*.log`;
Linux systemd user unit, logs via `journalctl --user -u peregrine`). It builds the app,
which takes a minute or two. On macOS it warns when the repo is inside Documents, Desktop,
Downloads or iCloud Drive, where privacy protection can block a background service; if so,
suggest moving the repo to a plain folder such as `~/code`. The zero-install alternative
is `npm run local` in a terminal or tmux session.
Verify: `npm run doctor` shows "Local service ... dashboard answering". Tell the user to
open http://localhost:3000/login (or their `PORT`) with the password from `.env.local`.

Finish with a short summary: what is configured, what was skipped and how to add it
later, and the everyday phrases: "review my matches", "tune Peregrine", "draft a cover
letter for <job>", "is Peregrine healthy?".
