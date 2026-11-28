# Operator configuration

Everything that makes Peregrine score jobs for one particular person lives in a
handful of files. The committed files in `examples/` are a **fictional** remote
data scientist / ML engineer; they show the format and are safe to share.

| File | What it is |
| --- | --- |
| `operator-profile.md` | The candidate: background, evidence, what they want and do not want, location. The scorer reads it whole. |
| `scoring-directives.md` | Optional calibration of the fit score (level, tie-breakers). Overrides the profile where they conflict. |
| `tracks.json` | The job types the candidate pursues, each with its own description, priority, routing, dealbreakers and policy overrides. |
| `gate-policy.json` | Optional overrides of what each finding costs: ceilings, adjustments, the pay floor, global dealbreakers. |
| `targeting.json`, `blocklist.json` | Title, location and employment-type targeting, and blocked employers (see the `$comment` in each example, and `filterPolicySchema` in `src/core/types.ts`). |

## Where your files go

Put your real files in `operator/local/` (gitignored). Every reader resolves a
file the same way: `operator/local/<file>` when it exists, else
`operator/examples/<file>`. Start by copying the examples and rewriting them.

The database is the runtime source of truth, and the dashboard Settings page
edits the same settings. Files and database are kept in step with:

```bash
npm run config:validate                 # check every file; never touches the database
npm run config:push                     # validate everything, then write it to the database
npm run config:pull -- --out /tmp/pull  # write the database values out, e.g. after dashboard edits
```

`config:push` writes nothing if any file is invalid, and refuses to overwrite
a value that was changed in the dashboard since the last push or pull (pull
it, merge, then push with `--force`). `config:pull` refuses to overwrite a
local file with edits that were never pushed. `--only profile,targeting`
limits either command to some files; `--allow-example` lets a missing local
file fall back to the fictional example.

## How scoring uses them

Scoring is gates-first. For every posting the model first records findings of
fact (which track the posting belongs on, the company's scale, the gate block
below, and which dealbreakers apply), and only then a 1-10 fit score. A
deterministic policy then turns the findings into ceilings and adjustments, so
a disqualifying fact can never be "tempered" into a high score. Both the
model's number and the final number are stored.

Prose decides what the model reads; the policy decides what a finding costs.
Editing the profile changes how postings are read and how well they fit;
changing what happens to, say, an on-site role is a `gate-policy.json` (or
track `policy`) edit.

### Gate findings

| Field | Values |
| --- | --- |
| `remote` | `remote_ok`, `residency_restricted`, `hybrid_or_onsite`, `outside_region`, `unclear` (relative to the candidate's location) |
| `orgType` | `in_house`, `agency_or_consultancy`, `staffing_single_client`, `staffing_multi_client`, `marketplace`, `public_sector`, `nonprofit`, `education`, `unclear` |
| `leadership` | `ic`, `manager_of_people`, `director_plus` |
| `ownership` | `independent`, `public`, `pe_lean_cut`, `pe_other`, `unknown` |
| `workforceCut`, `saleProcess` | a short summary, or null |
| `travel` | `none`, `occasional`, `regular`, `unclear` |
| `extremeHoursSignal`, `contractOrTemp` | true / false |
| `hoursPerWeek`, `payMin`, `payMax` | a number, or null |
| `payPeriod` | `hour`, `day`, `week`, `month`, `year`, or null |

### Gate policy defaults

`gate-policy.json` lists only what changes. Keyed ceiling maps merge with the
defaults key by key, and `null` removes a default ceiling.

| Field | Default | Meaning |
| --- | --- | --- |
| `hardFailScore` | `3` | Score a failed gate collapses to. Keep it below the digest threshold so a fail is stored but silent. |
| `noTrackCap` | `null` | Ceiling for a posting that fits no track; null means `hardFailScore`. |
| `remoteCaps` | `{ hybrid_or_onsite: 3, residency_restricted: 3, outside_region: 3, unclear: 5 }` | Suits a remote-seeking candidate. A candidate happy to commute sets `"hybrid_or_onsite": null`. |
| `orgTypeCaps` | `{ marketplace: 3 }` | |
| `leadershipCaps` | `{}` | e.g. `{ "director_plus": 4 }` for an IC-only search. |
| `travelCaps` | `{ regular: 5 }` | |
| `findingCaps` | `{}` | Keys `extremeHoursSignal`, `contractOrTemp`. |
| `titleFlagCaps` | `{}` | Keyed by a targeting title-flag prefix (`<prefix>:<term>`). |
| `peLeanCutDelta`, `workforceCutDelta`, `saleProcessDelta` | `-1` each | Adjustments, never gates. |
| `healthEventsFloor` | `-1` | Workforce cut and sale process together cost at most this. |
| `healthDeltaFloor` | `-2` | All ownership and health adjustments together cost at most this. |
| `payFloor` | `{ annualUsd: null, belowFloorCap: 4 }` | A stated USD range whose top (annualized) is under the floor is held at the cap. |
| `unverifiedLiveCap` | `null` | A posting no employer board backs never alerts instantly; set a number to also cap it. |
| `dealbreakers` | `[]` | Global dealbreakers (see below). |

Order of operations for one posting: the global policy is merged with the
chosen track's `policy`; every ceiling is collected and the tightest wins;
adjustments (health, the track's `scoreDelta`) move the fit score before that
ceiling; a failed gate takes no adjustments; then routing uses the track's
`routing` thresholds over the global ones. A failed gate or an unverified
posting never routes instant. Before an instant alert the posting is read a
second time (on by default) and routed on the lower of the two verdicts; two
readings that disagree on track never alert.

### Tracks

```jsonc
{
  "id": "applied-ml",            // lowercase slug, unique; "none" is reserved
  "name": "Applied ML",          // up to 60 characters, shown in Slack
  "description": "...",          // which roles belong here (the model reads it)
  "wants": "...",                // what makes a role excellent on this track
  "avoid": "...",                // soft negatives: lower the fit, never a gate
  "priority": 1,                 // 1-9, 1 most important: digest order and tie-breaks
  "scoreDelta": 0,               // -3..+1, applied before ceilings
  "routing": { "instantMin": 8, "digestMin": 5 },
  "dealbreakers": [],            // apply only on this track
  "policy": {},                  // gate-policy overrides for this track
  "enabled": true
}
```

One to eight tracks, at least one enabled. The default is a single `main`
track, so setup never waits on track design. With one track the model still
outputs its id, or `none` for off-target roles. Slack shows a track badge and
groups the digest by track only when more than one track is enabled. See
`examples/tracks.multi.example.json` for three tracks with different
priorities, a dealbreaker, a routing override and policy overrides.

### Dealbreakers

```jsonc
{ "id": "clearance-required", "description": "The role requires an active security clearance.", "effect": "fail" }
{ "id": "reporting-only", "description": "Mostly dashboards and recurring reports.", "effect": "cap", "cap": 4 }
```

The model reports the ids whose description the posting clearly meets; `fail`
collapses the score to `hardFailScore`, `cap` holds it at `cap`.

### Targeting: location

`targeting.json` `location` decides, before any model call, which postings may
reach the scorer. `remoteUs`, `hybridOrOnsiteStates` (by two-letter state
code), `otherUs` (on-site or hybrid in any state not listed) and `nonUs` each
take `eligible`, `soft` (allowed; the instant bar is one point higher),
`exceptional_only` (instant only at `routing.exceptionalOnlyMin`) or
`ineligible`. `countryCodes` lists the countries paid feeds are queried for.

`watchlistRelaxOtherUs` (default `false`): when `true` and `otherUs` is
`ineligible`, an on-site or hybrid US role in an unlisted state at a
**watchlist** company is treated as `soft` instead, so it still reaches the
scorer. Turn it on when the user would consider relocating or commuting for a
company they chose; leave it off for a remote-only search, where it would
spend a model call on every on-site US role at every watchlist company.
`nonUs` and the per-state settings are never relaxed.

## Library functions

Used by `scripts/config.ts` (the config commands above) and available to other scripts:

- `parseTracksFile(text)` (`src/core/tracks.ts`), `applyTracks(value)` and
  `getTracks()` (`src/core/settings.ts`).
- `parseGatePolicyFile(text)` (`src/core/scoring-gates.ts`),
  `applyGatePolicyOverrides(value)`, `getGatePolicyOverrides()` and
  `getGatePolicy()` (effective policy) (`src/core/settings.ts`).
- `resolveOperatorFile(fileName)` and `resolvePayloadPath(key)`
  (`src/core/payload-guard.ts`) for the local-else-example rule.

Parse functions throw a `ConfigFileError` listing every invalid path, so the
agent editing a file can fix it in one pass.
