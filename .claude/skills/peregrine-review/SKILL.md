---
name: peregrine-review
description: Review the jobs Peregrine found - summarise new and top matches since the last review, open a job's details and scoring rationale, mark jobs applied, dismissed, saved, interviewing and so on, and spot patterns that suggest tuning. Use when the user asks "what's new?", "review my matches", "show me today's jobs", "anything good?", "I applied to X", "dismiss that one", or "why did this score 8?".
---

# Review matches

Precondition to verify: `npm run doctor` shows the database and a recent poll. If no poll
has run, say so and offer peregrine-doctor or to start the service.

## Summarise what is new

1. `npm run jobs -- list --since last-review --json` (jobs scored since the last recorded
   review, including older postings scored late; the first time it falls back to seven
   days). Narrow when the list is
   long: `--min-score 6`, `--route instant,digest`, `--track <id>`, `--status new`.
2. Present the top of it as a short, scannable list: score, title, company, location or
   remote, pay if stated, and one line on why it scored as it did (the `rationale` field).
   Group by track when there are several. Lead with the instant-routed and the highest
   scores; mention how many lower ones there were without listing them all.
3. When the user has seen them, record the review: `npm run jobs -- reviewed`.

The ids in the list can be shortened to their first 8 characters in every command.

## Open one

`npm run jobs -- show <id>` (add `--json` for every field, `--full` for the whole
description). Explain the score from the stored verdict: the model's own score, the
ceilings or adjustments the gate policy applied (`modelScore` versus `score`), the
dealbreakers that matched, and the chosen track. Give the apply link. If the user wants a
letter, offer peregrine-cover-letter.

## Set a status

`npm run jobs -- status <id> <value>`:
- `applied`, `dismissed`, `archived`, or `new` (undo) set the job's own status; `applied`
  also files it under Applied on the dashboard's Funnel board.
- `saved`, `interviewing`, `offer`, `rejected` set its funnel stage; `untrack` clears it.
Confirm before changing several at once, and report what changed.

## Suggest tuning, sparingly

Watch for repeated patterns across reviews, not single cases:
- the user dismisses the same kind of role again and again (a title word, a location, an
  agency, a level) -> suggest an exclusion, a dealbreaker or a profile line;
- the user mentions good roles Peregrine missed -> check
  `npm run jobs -- list --all --text "<words>" --since 14d` and `npm run jobs -- stats`: was it
  never seen (watchlist or feeds), rejected by the title filter, or scored low?
- many instant pings the user does not care about -> raise `instantMin` or tighten titles.
Describe the evidence and the proposed change, then hand over to peregrine-tune if the
user agrees. Do not change configuration from a review without asking.
