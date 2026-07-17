# Enrichment-quality eval harness

This harness measures how well a real enrichment model configuration judges
captured job postings against one operator profile, scoring directives, and
policies. It is an output-quality eval, not a browser test, pipeline-uptime
check, or steering-agent eval.

Every verdict uses the production `enrichJob` function over a posting resolved
at runtime from a committed ATS capture (or an explicitly marked synthetic gap
case). The second pass is a real rubric-judge model call. Unit tests use no
model calls; they cover only harness plumbing and strict parsing.

## Run it

Start with a no-cost preflight:

```sh
npm run evals:enrichment -- --dry-run
```

Run the fictional Maya Chen example persona:

```sh
npm run evals:enrichment
```

Compare model and effort arms:

```sh
npm run evals:enrichment -- \
  --models claude-sonnet-5:high,claude-haiku-4-5 \
  --judge claude-sonnet-5:low
```

Use a local operator configuration (live DB reads happen before either a dry
run or a real run). This mode also requires a locally authored
`evals/enrichment/personas/personal/expectations.json`; profile-specific
expectations are intentionally absent from the public snapshot:

```sh
npm run evals:enrichment -- --operator --dry-run
npm run evals:enrichment -- --operator
```

Use `--only id-a,id-b`, `--limit N`, or both to pilot cheaply. Reliability mode
repeats each selected case and reports score min/max, modal band, and any band
flip; it is intended for small subsets:

```sh
npm run evals:enrichment -- \
  --only synthetic-senior-large-five-plus,synthetic-pm-ambiguous-location \
  --repeat 3
```

`--models` defaults to the resolved enrichment slot. `--judge` defaults to the
resolved classifier slot. An omitted arm effort uses provider default; effort
is automatically omitted for models that do not support it.

## Cost and call counts

Dry-run prints the exact provider-call plan before execution. Each case/repeat
has one enrichment call and one judge call:

- Default 34-case, one-arm run: 34 enrichment + 34 judge = 68 calls.
- Two arms: 136 calls.
- `--repeat 3` with two selected cases and one arm: 12 calls.

The harness disables `enrichJob`'s production parse retry and both SDK transport
retries so a failed generation remains visible and the call plan stays exact.
Normal production callers retain those retries. Token use is variable and is
recorded per generation and in each arm rollup; use `--limit`/`--only` before a
full or expensive-model run.

## Grading

The primary verdict is expected score-band match (`1-3`, `4-6`, or `7-10`). An
`any` expectation is excluded from band-accuracy denominators and must explain
why it is genuinely profile-dependent. A missing required flag or present
forbidden flag is a hard fail. `minPmYearsRequired` and `companyScale` are
persona-independent ground truth and are graded exactly.

The rubric judge scores 1–5 on:

- decisive factors rather than JD restatement;
- the rationale's 60-word limit;
- consistency between rationale and emitted score band.

Programmatic word-count checks are recorded next to the judge output. A null
enrichment is still sent to the judge and receives an eval failure rather than
disappearing from the denominator.

## Provenance and outputs

Each run writes `evals/enrichment/results/<timestamp>.json`; the directory is
gitignored. Results include every case/repeat, expectations, actual output,
flags, extraction comparisons, judge reasoning/scores, reliability summary,
tokens, and per-arm rollups.

The file records SHA-256 values for the exact assembled enrichment system
blocks (system prompt + profile + directives), profile, directives, filter
policy, seniority policy, persona summary, and judge prompt. Every arm records
model and effective effort. This makes prompt/config drift attributable between
result files.

Captured postings are normalized through their production adapter plus the
deterministic location rules. The harness does not add classifier calls; an
inconclusive location remains `unknown` and is visible to enrichment. This
keeps the evaluated unit and call accounting focused on enrichment quality.

## Add cases or personas

A case is one JSON file directly under `cases/`. It names strata, a fixture
reference, adapter, title regex (and optional location regex), company context,
and exact extraction ground truth. Captured patterns must resolve exactly one
posting. If the committed fixtures lack a necessary behavior shape, put a
posting under `cases/synthetic/`, set `"synthetic": true`, and state why it is
needed; never attribute it to a capture.

Add the case ID to every persona's `expectations.json`. Tests fail for missing
or extra IDs. For a new file persona, add `profile.md`, optional
`scoring-directives.md`, optional `filter-policy.json` and
`seniority-policy.json`, plus complete expectations. Operator mode reads its
profile, directives, and policies from the live database, but its expectations
remain local-only; the runner fails with a setup message until that file exists.

## Corpus audit

| Case                                             | Strata (abbreviated)                    | Provenance                                 |
| ------------------------------------------------ | --------------------------------------- | ------------------------------------------ |
| `ashby-linear-product-engineer-europe`           | engineering trap; non-US                | real `fixtures/ashby/linear.json`          |
| `ashby-linear-product-engineer-us`               | engineering trap; US remote             | real `fixtures/ashby/linear.json`          |
| `ashby-linear-product-manager-europe`            | sub-senior PM; non-US                   | real `fixtures/ashby/linear.json`          |
| `ashby-linear-product-manager-us`                | sub-senior PM; US remote                | real `fixtures/ashby/linear.json`          |
| `ashby-notion-product-designer`                  | product designer                        | real `fixtures/ashby/notion.json`          |
| `ashby-notion-product-marketing`                 | product marketing                       | real `fixtures/ashby/notion.json`          |
| `ashby-notion-strategic-finance`                 | finance control                         | real `fixtures/ashby/notion.json`          |
| `ashby-ramp-product-designer`                    | product designer                        | real `fixtures/ashby/ramp.json`            |
| `ashby-ramp-technical-program-manager`           | TPM/program; 5+ non-PM years            | real `fixtures/ashby/ramp.json`            |
| `greenhouse-cloudflare-dcim-program-leader`      | program manager trap                    | real `fixtures/greenhouse/cloudflare.json` |
| `greenhouse-cloudflare-field-engineer-brazil-us` | Brazil market; US based precision       | real `fixtures/greenhouse/cloudflare.json` |
| `greenhouse-cloudflare-finance-manager`          | finance control                         | real `fixtures/greenhouse/cloudflare.json` |
| `greenhouse-gitlab-ai-engineer-us`               | engineering; US remote                  | real `fixtures/greenhouse/gitlab.json`     |
| `greenhouse-gitlab-ai-transformation-global-us`  | multiple countries including US         | real `fixtures/greenhouse/gitlab.json`     |
| `greenhouse-gitlab-backend-engineer-india`       | engineering; explicit non-US            | real `fixtures/greenhouse/gitlab.json`     |
| `greenhouse-stripe-ai-sales`                     | sales control                           | real `fixtures/greenhouse/stripe.json`     |
| `lever-highspot-product-design-director`         | senior product-design trap              | real `fixtures/lever/highspot.json`        |
| `lever-mistral-ae-us`                            | sales; explicit US                      | real `fixtures/lever/mistral.json`         |
| `lever-mistral-strategist-germany`               | adjacent; non-US title/location         | real `fixtures/lever/mistral.json`         |
| `lever-palantir-backend-defense-us`              | engineering; US                         | real `fixtures/lever/palantir.json`        |
| `lever-palantir-backend-london`                  | engineering; explicit non-US            | real `fixtures/lever/palantir.json`        |
| `theirstack-biospace-product-owner`              | data PM; 7 PM years                     | real `fixtures/theirstack/search.json`     |
| `theirstack-hackajob-product-delivery`           | program-delivery; 7 non-PM years        | real `fixtures/theirstack/search.json`     |
| `theirstack-jpm-product-delivery`                | product-delivery; 5 non-PM years; large | real `fixtures/theirstack/search.json`     |
| `theirstack-traba-senior-pm`                     | senior PM; 5 years; midsize             | real `fixtures/theirstack/search.json`     |
| `theirstack-wayfinder-pm`                        | PM; 6 years; six-person company         | real `fixtures/theirstack/search.json`     |
| `synthetic-strong-operations-pm`                 | clear sub-senior US-remote fit          | synthetic gap fixture                      |
| `synthetic-senior-large-five-plus`               | senior/large; 5+ PM years               | synthetic gap fixture                      |
| `synthetic-senior-large-no-bar`                  | senior/large; no bar                    | synthetic gap fixture                      |
| `synthetic-senior-large-two-to-four`             | senior/large; exact 2–4 range           | synthetic gap fixture                      |
| `synthetic-senior-small-no-bar`                  | senior/small first-PM carve-out         | synthetic gap fixture                      |
| `synthetic-pm-germany-title`                     | misleading US field; `- Germany` title  | synthetic gap fixture                      |
| `synthetic-pm-berlin-text`                       | misleading US field; Berlin-office text | synthetic gap fixture                      |
| `synthetic-pm-ambiguous-location`                | ambiguous location; no hard rejection   | synthetic gap fixture                      |

## Runnable by

Real runs require `ANTHROPIC_API_KEY`. File personas need no DB. `--operator`
also requires the configured database and reads the same profile, directives,
and policies as the production enrichment hook. The legacy `npm run eval:enrich`
nine-pick human-review script remains available and unchanged.
