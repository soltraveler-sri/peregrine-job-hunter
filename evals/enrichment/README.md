# Enrichment-quality eval harness

This harness measures how well a real model configuration scores job postings
for one candidate: their profile, scoring directives, tracks and gate policy.
It is an output-quality eval, not a browser test, pipeline-uptime check, or
steering-agent eval.

Every reading goes through the production path: `enrichJob` (the same prompt,
tracks, dealbreakers and location context the enrichment hook passes), then
the deterministic gate policy (`applyGatePolicy`) and routing
(`computeRoute`). A second call is a rubric judge that grades the rationale.
Unit tests make no model calls; they cover the plumbing with mocked providers,
the corpus and the personas.

## Run it

Start with the no-cost preflight. It prints the persona's files, hashes, the
cases and the exact call plan:

```sh
npm run evals:enrichment -- --dry-run
```

On a Claude Code subscription (no API key; the `claude` CLI must be installed
and logged in):

```sh
# Scorer and judge both on the subscription
npm run evals:enrichment -- --models claude-cli:sonnet

# A small pilot first
npm run evals:enrichment -- --models claude-cli:sonnet --limit 4

# The multi-track persona
npm run evals:enrichment -- --persona example-multi-track --models claude-cli:sonnet
```

API models work too (`ANTHROPIC_API_KEY`, or `OPENAI_API_KEY` for `gpt-*`
arms), and arms can be compared side by side:

```sh
npm run evals:enrichment -- --models claude-cli:sonnet,claude-sonnet-5-5:medium --judge claude-cli:haiku
```

Options:

- `--models a,b` the scorer arms. A trailing `:low|medium|high|xhigh|max` sets
  effort (`claude-cli:opus:high`); without it no effort is sent and the
  provider default applies. Default: the resolved enrichment slot
  (`LLM_ENRICHMENT_MODEL`, else `claude-cli:sonnet` at medium).
- `--judge m` the rubric judge, `claude-cli:*` or an Anthropic API model.
  Default: the resolved classifier slot (`LLM_CLASSIFIER_MODEL`, else
  `claude-cli:haiku` at low).
- `--persona <id|dir>` a persona under `personas/` or any directory. Default
  `example`.
- `--only id-a,id-b`, `--limit N` select cases (in id order) to pilot cheaply.
- `--repeat N` reliability mode: repeats each case and reports score min/max,
  modal band and any band flip. Meant for small subsets.
- `--operator` score with the candidate configured in the database (see below).

## Call counts and cost

Each case and repeat is one scorer call and one judge call; the parse retry
and SDK transport retries are off, so the dry-run plan is exact (a scorer call
that comes back deferred, provider unavailable, skips its judge call).

- `example` persona, all 16 cases, one arm: 16 + 16 = 32 calls.
- `example-multi-track` persona, its 4 cases, one arm: 8 calls.
- Both personas, one arm: 40 calls. Each extra arm adds the same again.
- `--limit 4`, one arm: 8 calls. `--repeat 3` on two cases: 12 calls.

A `claude-cli:*` call runs on the subscription and prices at $0; it counts
against the subscription's usage limits instead. For API arms the cost table
reports `enrich $/case` (the arm's own model per generation), the shared judge
cost, and the total, at list price over the full input and output volume with
no prompt-cache discount; production caching makes the API figure lower. Rates
come from `estimateCostMicroUsd` in `src/llm/caps.ts`; an unverified rate is
marked `*`.

If the very first scorer call finds the provider unavailable (CLI missing or
not logged in, a usage limit), the run stops before writing a result file.

## What is graded

Per case, against the persona's expectation:

- **Final band** (the primary verdict): the band (`1-3`, `4-6`, `7-10`) of the
  score after the gate policy. `any` is excluded from the denominator; a list
  of bands accepts any of them. Both need a `note` saying why.
- **Model band** (optional): the band of the model's own fit score, before
  ceilings and adjustments. A strong-fit role behind an office requirement
  expects `modelBand: "7-10"` and `band: "1-3"`.
- **Track** (optional): the chosen track id, `none`, or a list of acceptable ids.
- **Dealbreakers**: the exact set of dealbreaker ids reported (default none),
  graded on every case.
- **Gates** (optional): the listed gate fields only. Enum fields take one value
  or a list of acceptable values; `workforceCut` and `saleProcess` are graded
  on presence (`true` means a non-null summary).
- **Route** (optional): `instant`, `digest` or `none` for a single reading
  under the persona's filter-policy thresholds and the chosen track's routing.
  Production adds a second reading before an instant alert and a freshness
  gate; the eval does neither.
- **Flags**: a missing `requiredFlags` entry or a present `forbiddenFlags`
  entry is a hard fail. Flags are the model's own plus those the gate policy
  derives (`below-pay-floor`, `pe-lean-cut`, `workforce-cut`, ...).
- **Company scale**: persona-independent ground truth, graded exactly.

The rubric judge scores 1-5 on decisive factors rather than restating the
posting, the rationale's 60-word limit, and consistency between the rationale
and the model's score band. A programmatic word count is recorded beside it. A
null output still goes to the judge and fails rather than leaving the
denominator.

The run prints a summary table per arm, a per-case table (track, model score,
final score, route, tightest ceiling), the cost table, and every disagreement
in words.

## Personas

A persona directory holds `expectations.json` and, optionally, `persona.json`
naming where each configuration file comes from (repo-relative paths):

```json
{
  "profile": "operator/examples/operator-profile.md",
  "scoringDirectives": "operator/examples/scoring-directives.md",
  "tracks": "operator/examples/tracks.multi.example.json",
  "gatePolicy": "operator/examples/gate-policy.json",
  "filterPolicy": "operator/examples/targeting.json"
}
```

An entry left out falls back to the conventional file in the persona directory
(`profile.md`, `scoring-directives.md`, `tracks.json`, `gate-policy.json`,
`filter-policy.json`, `seniority-policy.json`), and a missing optional file to
the shipped default (one `main` track, the default gate policy, the default
filter policy). The filter policy's `location` block becomes the scorer's
location context, and its `routing` sets the thresholds the route expectations
assume.

- `example`: the fictional remote ML / data-science candidate in
  `operator/examples/`, with its single track. Graded on all 16 cases.
- `example-multi-track`: the same candidate with
  `operator/examples/tracks.multi.example.json` (applied ML, analytics data
  science, contract). Graded on the 4 cases that exercise tracks.

Both personas read the filter policy from `operator/examples/targeting.json`,
the same file a new user starts from, so the eval cannot drift from it.

## Operator mode

`--operator` scores with the candidate configured in the database: profile,
directives, filter and seniority policy, tracks and gate policy, read exactly
as the enrichment hook reads them. It needs `DATABASE_URL` and a local
expectations file, `evals/enrichment/personas/personal/expectations.json`
(gitignored), written for that candidate. It runs the cases that file names
(any subset of the corpus):

```sh
npm run evals:enrichment -- --operator --dry-run
npm run evals:enrichment -- --operator --models claude-cli:sonnet
```

## Cases

A case is one JSON file directly under `cases/`, with its posting under
`cases/synthetic/`. Every posting is invented, with invented employers. A case
names its strata, the personas that grade it (`personas`, default
`["example"]`), the fixture and a title pattern, and the company scale as
ground truth. A fixture holds the posting (title, locations, workplace and
employment type, structured pay with its period, body HTML; an empty body is a
no-body posting and gets the `no_body` pipeline flag) and the company context
(notes carry facts like ownership or a workforce cut).

The pipeline's deterministic evidence is attached as in production: filter
flags, location flags, employment-terms flags and `no_body`. Captured postings
from a feed fixture (`"kind": "captured"`) are also supported.

To add a case, add the case and fixture files and an expectation in every
persona the case lists; tests fail on a missing or extra expectation. A test
also replays each expectation's findings through the gate policy at every
score its `modelBand` allows, so an expectation the policy cannot produce
fails without a model call.

| Case | Tests | `example` | `example-multi-track` |
| --- | --- | --- | --- |
| `strong-fit-senior-mle-forecasting` | Clean strong fit; tech lead with no reports is `ic` | 7-10, main, instant | 7-10, applied-ml, instant |
| `adjacent-analytics-reporting` | Analyst reporting work under a data-scientist title | 1-3, main or none, none | 1-3 or 4-6, analytics-ds, `reporting-only` |
| `adjacent-data-engineer` | Data-engineering role | 1-3 or 4-6, main or none | |
| `adjacent-research-scientist` | Research role in the candidate's domain; the papers-not-production directive | 4-6, main | |
| `adjacent-mlops-clearance` | MLOps platform role; global `clearance-required` | 1-3 (model 4-6) | |
| `off-target-telehealth-nurse` | Non-data control | 1-3, none, none | 1-3, none |
| `gate-hybrid-onsite` | Hybrid in another state | 1-3 (model 7-10), none | |
| `gate-residency-restricted-remote` | Remote for other states' residents | 1-3 (model 7-10) | |
| `gate-staffing-multi-client` | Staffing bench requisition | 1-3 | |
| `gate-marketplace` | Freelance marketplace listing | 1-3 | |
| `gate-regular-travel` | 30% travel | 4-6 (model 7-10), digest | |
| `gate-below-pay-floor` | Pay under the $140k floor | 4-6 (model 7-10), digest | |
| `gate-director-plus` | Leads managers | 4-6 | |
| `gate-pe-owner-workforce-cut` | Cost-cutting PE owner and a recent cut | 4-6 or 7-10 (model 7-10) | |
| `no-body-title-only` | Title only, no body | 4-6 or 7-10, main | |
| `multi-contract-engagement` | Contract: track policy and routing overrides | 4-6 (model 7-10), main, digest | 7-10, contract (no contract cap; routing 9/6) |

## Outputs and provenance

Each run writes `evals/enrichment/results/<timestamp>-<persona>.json`
(gitignored): every case and repeat with its expectation, the model output,
the gate verdict (ceilings, adjustments, routing), every grade, the judge's
reasoning, tokens, provider calls and per-arm rollups. It records SHA-256
values of the assembled scorer system blocks, profile, directives, filter and
seniority policy, tracks, gate policy, persona summary and judge prompt, plus
the source of each persona file, so prompt and configuration drift is
attributable between result files.
