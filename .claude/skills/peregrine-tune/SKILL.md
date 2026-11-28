---
name: peregrine-tune
description: Change what Peregrine looks for and how it scores - the candidate profile, targeted and excluded titles, location, employment types, alert thresholds, tracks (add, edit, remove, reprioritise), dealbreakers and the pay floor - then validate, push and explain the effect, optionally re-scoring recent jobs. Use when the user says things like "stop showing me X", "I also want Y roles", "too many alerts", "I'm missing good jobs", "add a track", "change my profile", or "tune Peregrine".
---

# Tune Peregrine

Preconditions to verify first: `operator/local/` exists and `npm run doctor` has no FAIL
(otherwise offer peregrine-setup or peregrine-doctor). Then make sure the files hold the
current truth: `npm run config:push -- --dry-run`. If it reports `REFUSED` for a file, the
dashboard changed it since the last sync: pull it first (`npm run config:pull -- --only <key>`,
where `<key>` is one of `profile`, `directives`, `tracks`, `gate-policy`, `targeting`,
`blocklist`; comma-separate several),
and if pull refuses too (local edits were never pushed), pull into a temp dir
(`--out $TMPDIR/peregrine-pull`), show the user the difference, and merge by hand.

## Find the right lever

Map the request to the file that controls it, and say which one you are changing and why.
Prose decides how a posting is read; the files' numbers decide what a finding costs.

| The user says | Change |
| --- | --- |
| "Never show me <title words>" | `targeting.json` `title.hardExclude` (or `hardExcludePatterns`) |
| "Also look for <role>" | `targeting.json` `title.include` (try it first as `wideNetTerms` too, to measure it) |
| "Wrong locations", "I'd commute to <city>" | `targeting.json` `location`; `gate-policy.json` `remoteCaps` |
| "I'd go on-site for a company on my watchlist" | `targeting.json` `location.watchlistRelaxOtherUs: true` (each such role then costs a scoring call) |
| "Too many / too few Slack pings" | `targeting.json` `routing.instantMin` / `digestMin`, or a track's `routing` |
| "Scores feel off for <kind of role>" | the profile's wants and don't-wants, `scoring-directives.md`, or a track's `wants` / `avoid` / `scoreDelta` |
| "Never <deal-breaking condition>" | `gate-policy.json` `dealbreakers` (or a track's `dealbreakers`) |
| "Nothing under $X" | `gate-policy.json` `payFloor` |
| "Never this company / agencies" | `blocklist.json` (it replaces the default list: keep the entries still wanted) |
| "I'm also after <different kind of job>" | `tracks.json`: add a track |

Evidence helps: `npm run jobs -- stats --since 7d` (what the title filter rejected and how
scores spread) and `npm run jobs -- list --since 7d --all --text "machine learning"` (quote words with spaces) show whether a
change would have mattered.

## Tracks

The default is one track, `main`. Adding, editing, removing or reprioritising tracks is a
`tracks.json` edit (format: `operator/README.md` and
`operator/examples/tracks.multi.example.json`):
- `priority` 1-9 (1 first) orders the digest and breaks ties;
- `scoreDelta` -3..+1 nudges a whole track before ceilings;
- `routing` overrides the alert thresholds for that track;
- `dealbreakers` and `policy` apply only on that track;
- `enabled: false` pauses a track without deleting it. At least one must stay enabled, at
  most eight in total, ids are lowercase slugs and `none` is reserved.
Postings that fit no enabled track are scored "none" and kept quietly.

## Apply

1. Edit the file(s) in `operator/local/` (never `operator/examples/`).
2. `npm run config:validate` and fix every error it lists.
3. `npm run config:push`. Read its notes back to the user (for example "feed queries
   regenerated").
4. Explain the effect in plain words: what will now pass, what will now be dropped or
   capped, what changes in Slack. Changes apply from the next poll; already-scored jobs keep
   their scores.

## Optional: re-check existing jobs

- Title or location rules: `npm run replay` shows which stored jobs would now pass or fail
  the filter (no model calls); `npm run replay -- --apply` stores the new outcomes. Jobs
  that newly pass and are still fresh get scored by later polls (model calls).
- Scores: `npm run jobs -- rescore --since 3d --limit 10` prints the jobs it would re-score
  and the number of model calls (one per job, two for a job that reaches the instant bar).
  Tell the user that number, and only with their yes run it again with `--yes`. Keep it
  bounded (`--limit` is at most 50); it counts against the weekly cap and their
  subscription usage. Old postings can route to the digest at most, so a re-score does not
  produce a burst of instant alerts.

## Settings that live in the dashboard

The poll window and timezone: `npm run schedule -- set --timezone <tz> --start <h> --end <h>
[--weekends on|off] [--business-hours on|off]`. Feed sources: `npm run feeds`. The weekly
model-call caps and the freshness windows are edited in the dashboard (Settings); point
the user there for those.
