# Peregrine Steerable Eval Coverage

target:
  integrationId: peregrine
  registry: peregrine.registry@2026-07-11
  ref: src/steerable/capabilities/meta

existingSuite:
  scannedFixtureCount: 0
  duplicateCandidatesSkipped:
    - none: this is the first Peregrine target suite

coverage:
  surfaces:
    intercepts: routing, policy, undo, cross-surface, and facts fixtures
    settings: navigation, policy, and cross-surface fixtures
    watchlist: poll policy and undo fixtures
  routeClasses:
    answer: peregrine.routing.answer, peregrine.routing.read-tool-answer
    single action: peregrine.routing.undo-directive, peregrine.routing.navigation, peregrine.routing.canonical-example, peregrine.routing.cover-letter-letters
    action chain: peregrine.routing.jobs-dump-chain
    workflow needing the loop: peregrine.routing.jobs-dump-workflow
    clarification: peregrine.routing.prose-fallthrough, peregrine.routing.ambiguous-clarification
    refusal/handoff: peregrine.routing.refusal
  policyMatrix:
    creative-tool/safe: peregrine.policy.nav-instant
    creative-tool/mutating: peregrine.policy.tracker-create-optimistic
    creative-tool/destructive: peregrine.policy.tracker-delete-gated
    quota-floor: peregrine.policy.poll-quota-gated
    override: peregrine.policy.filter-policy-override
  reversibility:
    undoable inverse: peregrine.undo.create-inverse
    snapshot restore: peregrine.undo.delete-snapshot
    irreversible disclosure/refusal: peregrine.undo.partial-poll-disclosure, peregrine.undo.refused-poll
    undo-all ordering: peregrine.undo.undo-all-reverse
    partial undo: peregrine.undo.partial-poll-disclosure
  crossSurface:
    success paths: peregrine.cross-surface.settings-success
    failure paths: peregrine.cross-surface.settings-timeout, peregrine.cross-surface.settings-capability-unavailable
  mandatoryNegatives:
    clarification: peregrine.routing.ambiguous-clarification
    refusal: peregrine.routing.refusal
    policy-denial: peregrine.policy.capability-denial
    undo-refusal: peregrine.undo.refused-poll

novelFixtures:
  added: 31
  ids: See the kind directories beside this summary; each fixture pins a distinct route, policy, undo, surface, or context cell. The cover-letter routing fixture (peregrine.routing.cover-letter-letters) was added when the block-assembly letter system was retired (2026-07-17): it pins that a "draft a cover letter" utterance routes to nav.open_surface for the letters surface, never to a removed block action.

secondRun:
  result: nothing-new
  reason: The registry-derived route classes, used policy cells, undo mechanisms, supported cross-surface path, and Intercepts context seam are covered.

## Scope and runner note

`npm run evals:steerable` resolves a read-only reference checkout from `STEERABLE_PROTOCOL_DIR` (default `~/.cache/steerable-protocol-ref`) so `tsx` can execute the canonical Node runner and import this TypeScript adapter. The adapter maps a deterministic null route to schema-supported clarification with `model_layer_excluded`; it does not claim to evaluate model routing. Live-model behavior, provider calls, databases, and network access are excluded from this deterministic suite.

## Duplicate avoidance notes

The pre-authoring and post-authoring scans found no existing non-sample Peregrine fixtures. Candidate wording variants for the same action were not added: each authored route either changes route class or parameter boundary; each policy fixture changes risk/floor/override/grant/availability; and each undo fixture changes mechanism, aggregate behavior, or handle status. A second pass adds nothing.
