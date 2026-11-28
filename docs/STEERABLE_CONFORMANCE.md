# Steerable Conformance Report — Peregrine

> **This app is a Steerable App: minimal conformance to Steerable Apps v0.1.**

- **Scope of the claim:** the authenticated dashboard's steering integration (`src/steerable/**`, `src/core/mutations/**`, `src/app/api/steer/**`, `src/components/steer/**`, ledger tables in `src/db/schema.ts`, fixtures in `evals/steerable/**`). Door two (external agent bridge) is not exposed; context ladder rungs 3–4 (annotated DOM / vision) are forbidden by policy. A `full`-level claim is not made.
- **Plan of record:** [STEERABLE_INTEGRATION.md](./history/STEERABLE_INTEGRATION.md) (historical: fit verdict, capability inventory, exclusions with reasons, posture rationale).
- **Spec version:** Steerable Apps draft v0.1 (reference checkout `github.com/soltraveler-sri/Steerable-Protocol` @ `0560965`).
- **Claim date:** 2026-07-11.
- **Currency:** the audit and the live verification below ran on an earlier build. Features removed since then (the letter workspace and the apply desk) are no longer part of the app; the current capability list is `src/steerable/capabilities/meta/actions.ts`, and `npm run evals:steerable` re-checks the deterministic fixtures against it.

## Audit

An independent full-checklist audit (SA-CONF-001..089, adversarial posture, model-diverse from the implementing agents) was executed on `main` @ `e9b4475`. Its local-path evidence log is intentionally omitted from the sanitized public snapshot; the remediation evidence and current boundary claims are retained below.

Result at audit time: **80 Pass · 2 Fail · 0 Flag · 7 Not applicable · 0 Pending · 0 Inconclusive.** Anti-pattern sweep clean apart from the one Fail's unsafe-magic implication.

### Remediation since the audit snapshot

| Audit item | Status | Remediation evidence |
|---|---|---|
| SA-CONF-079 (Fail → **Pass**) | Fixed in PR #82 (`95f8411`) | Pre-execution ledger durability barrier: every executor awaits `ledger.flush()` before running, so invocation-creation and policy-decision writes are durable before any mutation; a persistence failure aborts the step before its executor is invoked. `withPreExecutionLedgerBarrier` in `src/steerable/runtime/execution.server.ts` (both `ExecutionEngine` sites) + regression tests `src/steerable/runtime/ledger-barrier.test.ts`. |
| SA-CONF-002 (Fail → **Pass**) | Cascaded from SA-CONF-079; cleared by the same fix | All applicable Minimal+ MUST items now Pass. |
| SA-CONF-001 (N/A → **Pass**) | This document | The formal claim string above is the published claim. |
| SA-CONF-003 | Not applicable | `full` is not claimed. |
| F-002 flag | Fixed in PR #82 | `evals:steerable` script now runs from this checkout (`$PWD`-based paths); verified 30/30 green. |
| F-006 flag | Fixed in PR #82 | Vendored test files' import specifiers normalized; `VENDORED.md`'s imports-only divergence claim is accurate again. |
| F-003 flag (dormant `LedgerRedactor`) | Accepted | No declared action has `effects.sensitive: true`; the redactor is wired for the day one does. |
| F-004 flag (validation-constant drift risk) | Accepted, tracked | Human-path and steering-path length bounds are separately defined constants, currently equal. |
| F-005 flag (12KB `jobs.get_job` payload) | Accepted | Bounded and deliberate: the detail read tool exists precisely to keep full descriptions out of facts. |

Post-remediation checklist position: **83 Pass · 0 Fail · 0 Flag · 6 Not applicable** (SA-CONF-003 full-claim, SA-CONF-052 no rung-3, SA-CONF-083–086 no door two).

## Deterministic evals (SA-CONF-081)

30 fixtures across all five kinds run green through the canonical reference runner (`npm run evals:steerable`): intent-routing 10/10, policy-decisions 10/10, reversibility 6/6, cross-surface 3/3, facts-context 1/1. Coverage and recorded exclusions (model-layer routing is out of deterministic scope): [`evals/steerable/COVERAGE.md`](../evals/steerable/COVERAGE.md).

## Live verification (real browser, real database)

Chromium-driven E2E against the dev server and live Neon DB (2026-07-11; six passes total, final full-green pass on `c496536`; screenshots, panel transcripts, and server logs retained in the session record):

1. **Headline flow** — prose dump of two applied-to jobs → model-routed action chain → two `tracker.create_application` executions → cards appear on the Intercepts Funnel → **Undo all** reverses both via declared inverses → board restored. Verified at API level and twice in the full browser.
2. **Gated flow** — "run a poll now" on the watchlist surface renders the approval boundary with declaration-derived copy (MUTATING · IRREVERSIBLE · QUOTA · EXTERNAL) and a session-grant offer; Decline executes nothing (log-verified: no pipeline activity). On a surface where the action isn't live, the runtime stops safely with a legible message.
3. **Read-only flow** — board-count question answered from published facts ("400 total…" with per-temperature breakdown, matching the live board); no actions executed. History contamination (an earlier denied action hijacking a read question) is neutralized by a history-isolated validation retry.
4. **Cross-surface flow** — from Settings, "open intercepts and create a tracked job …" navigates, the persistent panel survives the client navigation with conversation and trail intact, the continuation resumes on surface registration, executes, the card appears, and Undo all reverts it. Duplicate resume posts receive a benign acknowledgement; failed boundaries still require explicit retry (SA-EXEC-176).

The browser passes surfaced and drove the fixes for five real defects the sandboxed tests could not see (PRs #81, #83, #84, #85, #86): a client-registry surface-filtering crash, a facts-publish lifecycle race, router history contamination, a per-page panel mount that destroyed state on navigation, and a spurious duplicate-resume error.

## Honest boundaries & known limitations

- The intent router's model layer (Haiku) is intentionally outside the deterministic eval suite; its contract (route classes, structured output, validation-before-execution, history-isolated retry) is enforced in code and covered by unit tests with a mocked provider. Single-sample model behavior varies.
- Known routing inconsistency (low severity, fails safe): "run a poll now" issued from a surface where `poll.trigger_run` isn't live safe-stops with a legible message instead of proposing the nav+poll chain, despite a prompt-contract example. A deterministic assist (rewrite unavailable-action proposals to nav chains when the action is live elsewhere) is the suggested follow-up.
- The ledger is durable (Neon) but session-trust is a single-operator cookie gate; there are no roles.
- Reversibility honesty: `poll.trigger_run` is declared irreversible (quota + external effects); tracked-application deletion is destructive with pre-mutation row-snapshot recovery; all other steering mutations carry executable inverses, and the pre-execution ledger durability barrier guarantees undo handles are recorded before any mutation runs.
