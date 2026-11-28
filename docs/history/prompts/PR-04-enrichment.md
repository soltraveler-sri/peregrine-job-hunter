> **Historical design document from the original build; may not match the current code.**

# PR-4 — Enrichment & routing: scoring, rationale, cover-letter config, cost caps

Read `DESIGN.md` §§7–8 (enrichment contract, routing semantics) and §13 (cost). PR-1..3 merged. A complete example `/operator/operator-profile.md` must exist before this PR's smoke loop can pass meaningfully; if it is still placeholder content, stop and request a completed profile.

## Scope

1. **Enrichment module** (`/src/llm/enrich.ts`):
   - Model: claude-sonnet-4-6 (configurable via settings). Max output ~500 tokens.
   - System prompt assembled from `/operator/operator-profile.md` + fixed scoring instructions (`/src/llm/prompts/enrich-system.md` — write this carefully; see guardrails).
   - Input: canonical job fields (title, company name + tier/tags/stage from the company row, locations, workplaceType, eligibility, comp, trimmed description) + filter flags (e.g. `senior_title`).
   - Output parsed through the PR-1 Zod contract: `{score, rationale, coverLetterConfig{template, sections, projects, angle}, flags}`. One retry on parse failure → then persist `enrichment_failed`, route to digest.
   - Token usage recorded on the enrichments row. DB-backed daily enrichment cap enforced (DESIGN.md §2.5); over cap → digest with `cap_exceeded`.
2. **Routing** (`/src/core/pipeline.ts`, replacing the PR-3 stub) per §7–8 semantics:
   - score ≥ instantMin → status `alerted`-pending (actual send is PR-5; for now mark `route=instant` on the job/enrichment and leave a clean call-site)
   - digest band → `route=digest`
   - `exceptional_only` location: instant only if score ≥ exceptionalOnlyMin
   - `soft` location: instant threshold +1
   - below digestMin → stored silent (`route=none`)
3. **Fixture day** (`/fixtures/fixture-day/`): ~30 synthetic canonical jobs covering every policy and routing branch (each location tier, NY exception both sides of the threshold, soft/hard title excludes, missing comp, classifier-ambiguous, cap-exceeded simulation). A test replays the full filter→(mocked)enrich→route path and asserts the exact expected route for each. Enrichment is mocked in unit tests (scores injected) — the policy logic, not the LLM, is under test here.
4. **Prompt quality harness** (lightweight): `npm run eval:enrich` runs the real enrichment over 8–10 hand-picked real jobs from fixtures (a mix of obviously-great fits, plausible fits, and clear non-fits given the operator profile) and prints score + rationale for human review. No automated assertion on scores beyond JSON validity — this is a judgment surface for the operator to tune the prompt/profile.

## Definition of done

- Fixture-day tests pass: every branch routes exactly as DESIGN.md §7 specifies.
- `npm run smoke:pr4` — live: takes 3 real rule-passing jobs from the database, runs real enrichment, asserts valid structured output, token counts recorded, caps decremented, routes assigned; then simulates cap exhaustion and asserts the digest fallback. PASS/FAIL printout.
- `npm run eval:enrich` output committed to the PR description for operator review.

## Anti-scope

No Slack sending. No UI. Do not modify adapters. Do not auto-tune the prompt based on eval output — flag observations for the operator instead.

## Guardrails

- The scoring instructions must demand calibration: 9–10 rare ("drop everything"), 7–8 strong fit worth instant interruption, 4–6 worth a daily glance, 1–3 noise. Instruct honest scoring against the configured example profile and directives—the system's value collapses if everything scores 7+.
- `coverLetterConfig.template/sections/projects` vocabulary comes from a `coverLetterOptions` block maintained inside operator-profile.md (template names, section names, project names from the pre-written block library). The prompt must choose only from that vocabulary.
- Keep enrichment a pure function of (job, company, profile, policy) — no DB access inside, for replay/eval reuse.
