# Steerable Integration — Plan of Record

**Target:** Peregrine — single-operator job-market instrument (Next.js 16 App Router, Neon Postgres/Drizzle, Anthropic SDK)
**Protocol:** Steerable Apps, spec suite draft v0.1 (reference checkout: `github.com/soltraveler-sri/Steerable-Protocol` @ `0560965`)
**Mode:** Full-build authorized (pre-production, unshipped). This document is the plan of record and audit trail, produced before implementation per the retrofit skill's Full-Build Mode. Branch policy: temp branches off `main`, merge to `main` only when tests, verification, and Vercel builds are green.
**Date:** 2026-07-10

---

## 1. Fit Verdict

**Verdict: `fits`** — the whole dashboard app, with the exclusions in §4.
**Scope:** the authenticated dashboard (`src/app/(dashboard)`) plus a new steering API. The marketing page, login, and cron machinery are out of scope.
**Existing integration state:** `absent` — but with one existing tool layer that must converge (the Operator Agent, below).

### Evidence

| Requirement | Evidence |
|---|---|
| Trusted app-owned executor seams (SA-CONF-015) | Every mutation already flows through `"use server"` actions gated by `requireDashboardAuth()`: 27 exported actions in `src/app/(dashboard)/actions.ts` and `src/app/(dashboard)/intercepts/tracker-actions.ts`. No client-side mutation path exists. |
| Typed state for facts/read tools (SA-CONF-017–019) | Zod-at-the-boundary throughout: `src/core/types.ts`, `src/core/settings.ts` (every settings value Zod-validated on read+write). Bounded, curated context is cheap to publish. |
| Surfaces (SA-CONF-020) | Routed dashboard pages map 1:1 to declared surfaces: `/intercepts`, `/watchlist`, `/operator`, `/settings`, `/ops`, `/jobs/[id]`. |
| Undo seams (SA-CONF-029, 073–077) | All steering-relevant mutations are small-table inserts/field-updates/deletes with capturable prior state: declared inverses and row snapshots are honest. Quota spends (poll runs) are honestly irreversible. |
| Model plumbing (chat agent) | `@anthropic-ai/sdk` with `messages.stream`/`messages.parse` + `zodOutputFormat` already in production (`src/llm/*`); a working streaming NDJSON chat panel + manual tool loop already exists (`src/app/api/operator-agent/route.ts`, `src/components/operator/OperatorAgent.tsx`). |
| Duplicate-tool-layer risk (SA-CONF-007, 026) | The Operator Agent declares 3 hand-written `Anthropic.Tool`s (`route.ts:60–100`) outside any registry. **Convergence required**: these become registry declarations and the agent derives its tools from the registry (§6.6). |
| Headline use case | "Paste a dump of jobs I applied to → agent creates tracked cards on the Intercepts funnel" maps to a chain of `tracker.create_application` actions against the deliberately isolated `trackedApplications` table (`src/db/schema.ts:342`, `tracker-actions.ts:40`) — durable, zero pipeline blast radius, fully invertible (delete-by-id). Near-ideal Steerable showcase. |

### Anti-pattern risks observed
- **Duplicate tool layers** (existing): Operator Agent tools are hand-written. Resolved by convergence (§6.6).
- **Plan-everything** (design risk): the natural instinct to gate DB writes would kill the dump→create loop. Resolved by posture choice (§5) — `creative-tool` grid keeps mutating+undoable at Optimistic chain.
- **Chatbot veneer** (design risk): avoided by declaring real executors, not a Q&A bot.

### Architectural adaptation vs. the reference example
Design Studio runs the whole runtime client-side. Peregrine's mutations are server-side (server actions → Neon). Therefore:
- **Registry, policy, execution, ledger run server-side** inside the steering API route. Executors call the same core mutation functions the server actions call (extracted so each mutation has exactly one implementation — see §6.1).
- **Facts publish client-side** (surface components publish via `usePublishedFacts`); the chat panel sends the current surface ID + facts snapshot with each request. Surface liveness = client-reported live surface.
- **Ledger is DB-backed** (undo must survive requests; in-memory would be dishonest for durable server mutations).
- Existing FormData+`redirect()` server actions remain the human path; both they and declared executors consume the extracted core mutation functions.

---

## 2. Surface Map

| Surface ID | Route | Role | Capabilities live here |
|---|---|---|---|
| `intercepts` | `/intercepts` | Primary. Kanban (Drift/Strata/Sweep/Funnel) + Ledger | tracker.* actions, jobs.* actions, jobs/tracker read tools, intercepts facts |
| `job-detail` | `/jobs/[id]` | Opportunity detail + triage | `jobs.set_status`, `jobs.set_track_status` (multi-surface listing per SA-DECL-045/085), `jobs.get_job` |
| `watchlist` | `/watchlist` | Company fleet management | watchlist.* actions, `poll.trigger_run`, watchlist read tools + facts |
| `operator` | `/operator` | Letter library + materials | letters.* actions (converged Operator Agent), letters read tool + facts |
| `settings` | `/settings` | Policy & profile configuration | settings.* actions, settings facts |
| `ops` | `/ops` | Engine readout (read-mostly) | ops read tools + facts only; no actions |

Navigation between surfaces: `nav.open_surface` (safe, undoable) — available on every surface. The chat panel is global (mounted in `DashboardShell`), so steering is available on all surfaces.

---

## 3. Capability Inventory

### 3.1 Actions (18)

Classification per SA-POL-020..034 (risk = highest normal valid execution effect; ambiguity classifies upward). `effects.external: true` on every durable Neon write per SA-POL-061. All IDs use `verb_noun` final segments (SA-DECL-013); no `idException` needed.

| # | Action ID | Executor (extracted from) | risk | reversibility | effects (ext/cost/sens) | confirm | Undo mechanism |
|---|---|---|---|---|---|---|---|
| 1 | `tracker.create_application` | `tracker-actions.ts:40` | mutating | undoable | ✓/none/– | never | declared_inverse: delete by returned id |
| 2 | `tracker.update_application` | `tracker-actions.ts:53` | mutating | undoable | ✓/none/– | never | declared_inverse: restore captured prior fields |
| 3 | `tracker.set_stage` | `tracker-actions.ts:71` | mutating | undoable | ✓/none/– | never | declared_inverse: restore prior status |
| 4 | `tracker.delete_application` | `tracker-actions.ts:85` | **destructive** (hard delete, SA-POL-032) | snapshot | ✓/none/– | policy | runtime_snapshot: full-row capture, re-insert same id |
| 5 | `jobs.set_track_status` | `tracker-actions.ts:104` | mutating | undoable | ✓/none/– | never | declared_inverse: restore prior trackStatus (incl. null) |
| 6 | `jobs.set_status` | `actions.ts:50` | mutating | undoable | ✓/none/– | never | declared_inverse: restore prior status + statusChangedAt |
| 7 | `watchlist.add_company` | `actions.ts:73` | mutating | undoable | ✓/none/– | never | declared_inverse: delete inserted row (ATS probes are read-only) |
| 8 | `watchlist.update_company` | `actions.ts:104` | mutating | undoable | ✓/none/– | never | declared_inverse: restore prior tier/status/tags |
| 9 | `watchlist.retry_resolve` | `actions.ts:124` | mutating | undoable | ✓/none/– | never | declared_inverse: restore prior ats fields/status (probe is a read) |
| 10 | `watchlist.promote_company` | `actions.ts:236` | mutating | undoable | ✓/none/– | never | declared_inverse: restore prior status/origin fields |
| 11 | `watchlist.dismiss_discovered` | `actions.ts:271` | mutating | undoable | ✓/none/– | never | declared_inverse: restore prior status |
| 12 | `poll.trigger_run` | `actions.ts:207` | mutating | **irreversible** | ✓/**quota**/– | policy | honest_irreversible (LLM + TheirStack spend, alerts may fire) |
| 13 | `settings.set_freshness` | `actions.ts:389` | mutating | undoable | ✓/none/– | never | declared_inverse: restore prior value |
| 14 | `settings.set_caps` | `actions.ts:375` | mutating | undoable | ✓/none/– | never | declared_inverse |
| 15 | `settings.set_timezone` | `actions.ts:433` | mutating | undoable | ✓/none/– | never | declared_inverse |
| 16 | `settings.set_poll_schedule` | `actions.ts:406` | mutating | undoable | ✓/none/– | never | declared_inverse |
| 17 | `settings.set_filter_policy` | `actions.ts:351` | mutating | undoable | ✓/none/– | **policy** (+ override, §5) | declared_inverse: restore prior policy JSON |
| 18 | `letters.create_block` / `letters.update_block` (two declarations) | operator-agent `executeTool` / `actions.ts:453` | mutating | undoable | ✓/none/– | never | declared_inverse: delete / restore prior content |
| — | `nav.open_surface` | client navigation (router.push via steering events) | safe | undoable | –/none/– | never | declared_inverse: navigate back |

Notes:
- `settings.update_profile` (`actions.ts:614`) is **included** as action 19 — mutating/undoable (prior markdown restored), `effects.sensitive: false` (single-operator personal tool; the profile already flows to the model provider in the existing enrichment path).
- `letters.save_playbook` (`actions.ts:554`) included as action 20 — mutating/undoable.
- Params: strict Zod schemas per action (SA-DECL-016/017), e.g. `tracker.create_application` = `{ title: string(1..200), company?: string(..160), status: enum(saved|applied|interviewing|offer|rejected) = "applied", description?: string(..20000) }`. Never a flattened NL string (SA-DECL-018).

### 3.2 Read tools (8)

All side-effect-free, bounded outputs, strict params (SA-DECL-060..069):

| Read tool ID | Query | Bounds |
|---|---|---|
| `jobs.list_opportunities` | filtered pipeline jobs (status/route/minScore/company/text, limit ≤ 50) | summary rows: id, title, company, score, status, trackStatus, route, postedAt |
| `jobs.get_job` | one job + latest enrichment | full detail minus raw payload |
| `tracker.list_applications` | funnel cards (pipeline-filed + manual), stage filter | summary rows |
| `watchlist.list_companies` | companies by status/tier, limit ≤ 100 | name, ats, tier, status, lastPolledAt, failures |
| `letters.list_blocks` | letter blocks by kind | slug, kind, title, updatedAt (not full content unless `includeContent` for one slug) |
| `ops.get_poll_status` | last N poll runs | counts, errors, timestamps |
| `ops.get_usage` | weekly LLM usage vs caps | per-kind counts/tokens/cost |
| `settings.get_settings` | current settings snapshot | filter policy, caps, freshness, schedule, timezone |

### 3.3 Facts (per surface, ≤ a dozen each; SA-DECL-078)

Published client-side by the live surface, sent with each steering request.

- **intercepts**: `view.current` (kanban|ledger), `layout.current` (drift|strata|sweep|funnel), `counts.by_temperature`, `counts.by_funnel_stage`, `counts.total_pipeline`, `counts.total_manual`, `top_opportunities` (top 3: id/title/company/score), `filters.active` (ledger filters), `last_poll_at`.
- **job-detail**: `job.id`, `job.title`, `job.company`, `job.score`, `job.status`, `job.track_status`, `job.route`, `job.apply_url_present`.
- **watchlist**: `counts.by_status`, `counts.by_tier`, `resolve_failed.count`, `discovered.count`, `last_poll_at`, `poll_window.active_now`.
- **operator**: `blocks.count_by_kind`, `resume.present`, `playbook.present`, `vocabulary.slugs` (bounded list of block slugs).
- **settings**: `caps.weekly`, `freshness.windows`, `timezone`, `poll_schedule.window`, `profile.present`, `models.configured`.
- **ops**: `last_run.summary`, `errors.recent_count`, `usage.this_week`, `health.status`.

### 3.4 Context ladder position
Rungs 1–2 only. **Rung 3 (annotated DOM) and Rung 4 (vision) are forbidden by policy** (SA-CTX-007) — conformant per SA-CTX-107; declared capability use never requires them (SA-CONF-048 N/A by policy).

---

## 4. Excluded as poor fit (with reasons)

| Capability candidate | Reason for exclusion |
|---|---|
| Cron pipeline internals (`/api/poll`, `/api/digest`, `/api/heartbeat` behaviors, feed cursor management) | Machine-scheduled background operations, not user steering. Only the explicit `poll.trigger_run` is exposed. |
| Slack notification sending (`sendInstantAlert`, digest) | Irreversible external sends fired by pipeline routing policy; steering them manually would bypass the freshness gate and dedup invariants (memory: all ingestion routes through `processNewJob`). No honest undo; no user need. |
| `letters.delete_block` | The existing Operator Agent deliberately has **no delete tool** (product decision, `operator-agent/route.ts`). Preserved: deletion stays human-only via the UI. |
| Letter draft assembly/editing (`saveDraft`, `reassembleDraftAction`) | Deeply interactive editor flow on `/jobs/[id]/letter`; agent value low, risk of clobbering hand-edits high. Human-path only in v1. |
| `uploadResume` | File upload is not a chat-expressible typed action. |
| `bulkImport` (CSV) | Superseded for steering purposes by the dump→create chain and `watchlist.add_company`; the CSV file-upload path stays human-only. |
| Feed source editing (`updateFeedSource`) | High blast radius on ingestion cost (TheirStack credits) for near-zero conversational value in a single-operator tool. |
| Door two (MCP bridge, SA-BRIDGE) | Stage-3 scope; `externalExposure` left at materialized `none` for every capability. SA-CONF-082 satisfied by non-exposure; 083–086 N/A. |
| DOM/vision context rungs | Forbidden by policy; see §3.4. |
| Auth/session actions (login/logout) | Steering must never manage its own session authority. |

---

## 5. Posture & Policy

**Preset: `creative-tool`**, with targeted stricter overrides.

Rationale: Peregrine is a single-operator personal instrument. Nearly every durable write is the operator's own tracking/config data with an executable inverse; regret cost is low and reversal is cheap. The product goal — the fast dump→create loop — is exactly the reference UX. Under `business-app`, mutating+undoable resolves to Gated suffix, which would put an approval ceremony on every tracked-card creation: the plan-everything anti-pattern for this product. Under `creative-tool`, mutating+undoable → **Optimistic chain** (live execution, visible trail, undo-all) and the real boundaries still gate via effect floors: `effects.cost: quota` floors `poll.trigger_run` at **Gated suffix** (SA-POL-161); destructive+snapshot (`tracker.delete_application`) → **Gated suffix** by grid.

**Overrides** (policy config, never declaration mutations — SA-POL-113):
- `settings.set_filter_policy` → minimum **Gated suffix**. A bad filter policy silently reshapes the entire pipeline; regret is delayed and diffuse even though the value is invertible.
- No less-restrictive overrides.

**User autonomy setting:** a steering-settings control allowing the operator to lower autonomy ("ask before durable changes") — SA-POL-110. Raising above default is not offered.
**Scoped grants:** session-scoped, action-ID-subject grants offered after repeated approvals of the same non-destructive gate (e.g. `poll.trigger_run`); never for destructive, never suppressing `confirmation: always` (SA-POL-129/131/132).
**Runtime signals:** router-confidence demotion, explicit input, at most one rung, recorded in rationale (SA-POL-122–125). Absence of a signal is not low confidence.
**Policy engine:** vendored `@steerable/core` `resolveActionPolicy`/`resolveChainPolicy` — pure functions with recordable rationale (SA-POL-100..108); every decision persisted to the ledger (SA-POL-109).

---

## 6. Chat-Agent Design

### 6.1 One executor source of truth
Each steered mutation's core logic is extracted into a plain function (e.g. `src/core/mutations/tracker.ts`) consumed by **both** the existing FormData server action (human path) and the declared action's `execute` (steering path). The declaration is the single source of action meaning (SA-DECL-093); the extracted function is the single trusted executor implementation.

### 6.2 Runtime placement
- Vendored `@steerable/core` + `@steerable/react` under `src/steerable/vendor/` (packages are tested but unpublished; vendoring is the skill-recommended path). Vendored source is imported directly by the Next.js build — no second package manager, no checked-in build output.
- Declarations in `src/steerable/capabilities/*.ts` (one module per surface), compiled by `CapabilityRegistry` at module scope on the server; the same declaration modules (minus executors) inform the client facts publishers.

### 6.3 Request flow (`POST /api/steer`, NDJSON streaming — same idiom as the existing operator-agent route)
Request: `{ message, history, surfaceId, facts, autonomySetting }`.

1. **Intent router** (SA-EXEC-020..035): two layers.
   - *Deterministic layer*: registry-derived matcher over declaration examples/guidance for canonical phrasings → route class + params with zero model calls (<100 ms). This layer is what intent-routing eval fixtures assert.
   - *Model layer*: one Haiku (`models.classifier`) structured-output call (`zodOutputFormat`) producing `{ routeClass, actions[], params, escalationReason | clarification | refusal }` for everything else. Registry-derived prompt (SA-DECL-105); usage recorded under the existing `agent` cap kind.
2. **`answer`** → respond from facts/read tools (Read-only; no execution).
3. **`single action` / `action chain`** → validate (registry, strict params, preconditions) → `resolveChainPolicy` → execute via vendored `ExecutionEngine`: direct dispatch or optimistic chain with per-step NDJSON events (`step_start/step_result/undo_available`), no extra model round trip (SA-EXEC-058/060).
4. **Gated suffix / Plan preview / Step-gated** → execute eligible prefix, persist the held suffix + policy rationale in the ledger, end the stream with a `held` event carrying `invocationId` + declaration-derived gate copy. The chat panel renders the approval sheet / plan card; `POST /api/steer/resume { invocationId, decision }` executes or declines the suffix after revalidation (SA-EXEC-090..100, 130..136).
5. **`workflow needing the loop`** → bounded Sonnet tool loop (existing operator-agent loop pattern, `MAX_TOOL_ITERATIONS`-style cap + time budget, SA-EXEC-118) with tools = `createEcosystemAdapter(registry, posture).toolSchemas` and **`canUseTool` enforced at every dispatch** (deny → tool error; needs-approval → held-suffix machinery above). Read tools are exposed to the loop alongside actions.
6. **`clarification` / `refusal-handoff`** → streamed as such, recorded in ledger.

The headline dump→create flow: router extracts ≤5 creates as a direct `action chain`; larger dumps escalate to the loop, which parses and creates cards one by one with observation — either path lands as an optimistic chain/trail with undo-all.

### 6.4 Cross-surface execution (SA-EXEC-160..179)
Executors are server-side, so a destination surface need not be mounted to *execute* — but surface preconditions are honored for policy/UX legibility. When a chain step is scoped to a non-live surface: the engine emits a `navigate` event (`nav.open_surface`), persists the remaining suffix as a continuation (same machinery as held suffixes), and the client auto-navigates; on arrival, surface registration triggers `POST /api/steer/resume { invocationId, surfaceRegistered }`. Bounded wait: if no resume within 5000 ms (SA-EXEC-167), the invocation is marked failed-at-boundary legibly, prefix undo preserved (SA-EXEC-173).

### 6.5 Steering UX surfaces (SA-EXEC-200..207)
Global chat panel in `DashboardShell` (Peregrine "Falcon × B-21" aesthetic; brightness-is-signal): message stream, **activity trail** (per-invocation step rows: pending/executing/succeeded/held/failed/undone, declaration-derived titles), **approval sheet / plan card** for held work, **undo** per-step and **Undo all** per-invocation, cross-surface waiting/failure states. Undo: `POST /api/steer/undo { invocationId, stepId? }` → trusted undo executors, reverse order, partial undo disclosed (SA-LED-110..120).

### 6.6 Operator Agent convergence (SA-CONF-007/026)
The existing `/api/operator-agent` hand-written tool layer is retired. `letters.create_block`/`letters.update_block` become registry declarations; `letters.list_blocks` becomes a read tool. The Operator page keeps its chat affordance, but it is the same steering agent scoped to the `operator` surface (the librarian persona and no-authoring guardrails move into declaration `guidance` + surface-scoped prompt fragment derived from the registry). Deletion test (SA-CONF-026): removing a letters declaration removes it from the model tool schema, policy, prompt, and evals in one edit.

### 6.7 Ledger (SA-LED)
DB-backed (Neon/Drizzle), new tables: `steering_invocations` (recordId, sequence, surfaceRef, initiator, intent, approval state, policy decision records jsonb) and `steering_steps` (stepId, order, actionId, params, status, writes, undo handle jsonb — mechanism, payload, status incl. available/attempted/succeeded/failed/superseded — result/error, repair linkage). Append-only historical facts; later-fact attachment allowed (SA-LED-003). Redaction not required (no `effects.sensitive: true` actions), structure supports it.

---

## 7. Undo Strategy Summary

| Mechanism | Applied to |
|---|---|
| `declared_inverse` (delete-by-id) | creates: tracker.create_application, watchlist.add_company, letters.create_block |
| `declared_inverse` (restore captured prior values) | all field-set actions: tracker.update/set_stage, jobs.set_status/set_track_status, watchlist.update/retry_resolve/promote/dismiss, settings.*, letters.update_block, nav.open_surface (navigate back) |
| `runtime_snapshot` (full-row capture → re-insert) | tracker.delete_application |
| `honest_irreversible` (disclosed, no handle) | poll.trigger_run |

Supersession: undo handles are validated at undo time (e.g. prior-value restore checks the row still exists); superseded/expired handles are recorded and disclosed, never silently skipped (SA-LED-077, 113–116). Undo-all rolls back reverse execution order (SA-LED-112).

---

## 8. Eval Plan

- **Target adapter** (`evals/README.md#target-adapter-interface`): `src/steerable/eval-adapter.ts` compiled/bundled to `steerable-eval-adapter.mjs`, implementing `target` (integrationId `peregrine`, registry `peregrine.registry`, dated version), `route` (deterministic router layer), `resolve`, `execute`, `undo`, `context` — against the real registry with in-memory executor doubles (deterministic, zero network/model calls, fixed clock; the Design Studio adapter is the pattern).
- **Fixture suites** in `evals/steerable/` (repo-local), kind-based layout, run via the canonical runner: `node ~/.cache/steerable-protocol-ref/evals/run-fixtures.mjs --adapter=… --fixtures=…`.
- Coverage per the eval-authoring skill DoD: all six route classes (incl. clarification/refusal negatives); policy matrix cells actually used + quota floor + destructive gate + override + user-lowering + grant prohibitions; every undo mechanism (inverse, snapshot, undo-all, partial-undo disclosure, honest-irreversible refusal); cross-surface success/timeout; facts-context for `intercepts` + one read tool. Headline fixture: jobs-dump → chain of `tracker.create_application` → undo-all.
- Model-quality checks (real Haiku routing) are explicitly **outside** the deterministic suite; a small manual smoke script exists under the LLM-cost discipline, not in CI.

---

## 9. Conformance Mapping (SA-CONF)

Claim target: **`minimal` conformance**, honestly scoped; full-level items implemented where they fall out naturally (presets ship complete in vendored core → SA-CONF-035; tool loop implemented → SA-CONF-056/063 in scope).

| Range | Disposition |
|---|---|
| 001–005 claim/evidence | Conformance report produced by the integration-audit skill at the end; item-level evidence. |
| 006–026 declarations/registry | Vendored `CapabilityRegistry` + declarations as above; one source of truth; deletion test on letters convergence; `externalExposure` materialized `none`. |
| 027–043 policy | Vendored pure resolvers; creative-tool + overrides; clean safe+reversible ungated (nav.open_surface is the canary); quota floor on poll; grants/user-lowering/demotion per spec. |
| 044–052 context | Rungs 1–2 only; 048/049 satisfied by policy-forbidden lower rungs; facts finite/enumerable/bounded. |
| 053–068 execution | Router contract + no-NL-escalation; direct dispatch no-ceremony; optimistic chain + undo-all; gated suffix held boundary via resume endpoint; cross-surface bounded wait 5000 ms; visible activity trail; stop-on-unavailable. |
| 069–081 ledger/undo | DB ledger, minimal records, policy/result separation, executable handles, snapshot pre-mutation capture, honest-irreversible records, undo-all full-or-disclosed-partial, registry-derived eval traces. |
| 082–086 door two | Not exposed; 082 pass by boundary, 083–086 N/A. |
| 087–089 | No universal ceremony (posture-resolved); vendored API presented as implementation choice; framework/developer boundary preserved. |

---

## 10. Build Sequence (GitHub milestone: PR-scoped issues)

1. **Vendor the Steerable runtime** — `src/steerable/vendor/{core,react}`, build/test wiring, smoke test compiling a stub registry.
2. **Registry + surfaces + facts + read tools** — all six surfaces declared; client facts publishers; server read-tool queries; registry compile tests.
3. **Actions wave 1: tracker + jobs (intercepts/job-detail)** — extract core mutation functions; declarations with inverses; strict-param + undo tests.
4. **Actions wave 2: watchlist + settings + nav** — same pattern; poll.trigger_run with honest irreversibility.
5. **Policy: posture, overrides, autonomy setting, grants** — policy config module + matrix tests (incl. negative cases).
6. **Ledger + undo** — Drizzle migration, DB `ActionLedger`, undo endpoints, supersession handling, tests.
7. **Chat surface + router + execution paths** — `/api/steer` (+ `/resume`, `/undo`), deterministic+Haiku router, direct dispatch, optimistic chain, gated suffix, tool loop via ecosystem adapter, chat panel + activity trail + approval sheet + undo UI in the shell.
8. **Cross-surface continuation** — nav action, client surface registration, continuation resume, bounded wait + failure states.
9. **Operator Agent convergence** — retire hand-written TOOLS; letters declarations; operator-surface persona; deletion test.
10. **Evals** — target adapter + fixture suites authored per eval-authoring skill, green via canonical runner.
11. **Integration audit + final verification** — integration-audit skill sweep (SA-CONF-001..089), fix blockers, E2E demo (typed instruction → action → visible result → undo) in the running app, conformance report, final report.

Each issue carries: intent, in/out scope, guardrails (mutation only via declared executors; one declaration source; no ceremony on clean safe+reversible; executable or honestly-disclosed undo), and acceptance criteria citing the SA-CONF items above.
