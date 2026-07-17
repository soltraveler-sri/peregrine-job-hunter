import {
  CapabilityRegistry,
  ExecutionEngine,
  InMemoryLedger,
  defineAction,
  defineFacts,
  defineReadTool,
  resolveActionPolicy,
  resolveChainPolicy,
  runUndoHandle,
  undoAll,
  type ActionExecutionContext,
  type ActionUndoInput,
  type PolicyInputs,
  type ScopedGrant,
  type StateSnapshotAdapter,
  type SurfaceReadiness,
} from "@steerable/core";
import {
  actionMeta,
  factsMeta,
  readToolMeta,
  surfaceMeta,
  validateFactsSnapshot,
} from "@/steerable/capabilities/meta";
import { STEERING_POLICY_OVERRIDES } from "@/steerable/policy-config";
import { routeDeterministic } from "@/steerable/router/deterministic";

const fixedNow = new Date("2026-07-11T12:00:00.000Z");
const target = {
  integrationId: "peregrine",
  registry: {
    id: "peregrine.registry",
    version: "2026-07-11",
    ref: "src/steerable/capabilities/meta",
  },
} as const;

type Fixture = { given: Record<string, unknown> };
type ProposedStep = { stepId: string; actionId: string; params?: Record<string, unknown> };
type ReversibilityStep = ProposedStep & { status: string; undoHandleStatus: string };

/**
 * Canonical eval-runner adapter. It deliberately imports only declaration meta,
 * the deterministic router, the pure policy resolver, and vendored core seams.
 * No DB, model, network, or product mutation module is reachable from here.
 */
const adapter = {
  target,
  route,
  resolve,
  execute,
  undo,
  context,
};

export default adapter;
export { adapter as evalAdapter };

function route(fixture: Fixture) {
  const given = fixture.given as {
    surfaceId: string;
    utterance: string;
    facts?: Record<string, unknown>;
  };
  const harness = createHarness([given.surfaceId]);
  const routed = routeDeterministic(given.utterance, {
    registry: harness.registry,
    surfaceId: given.surfaceId,
    facts: given.facts,
  });

  if (!routed) {
    // The schema has no null-route class. This is an honest boundary marker:
    // deterministic routing stopped and the excluded model layer would decide.
    return {
      routeClass: "clarification",
      negativeCase: "clarification",
      clarification: {
        missing: ["model_routing"],
        message: "Deterministic routing falls through to the model layer.",
      },
      escalationReason: "model_layer_excluded",
    };
  }

  if (routed.routeClass === "single_action" || routed.routeClass === "action_chain") {
    return {
      routeClass: routed.routeClass === "single_action" ? "single action" : "action chain",
      negativeCase: "none",
      actions: routed.actions?.map((action) => ({
        actionId: action.id,
        surfaceId: given.surfaceId,
        params: action.params,
      })),
      directive: routed.directive,
      trace: { source: routed.source, directive: routed.directive?.kind },
    };
  }

  if (routed.routeClass === "workflow_loop") {
    return {
      routeClass: "workflow needing the loop",
      negativeCase: "none",
      escalationReason: routed.escalationReason,
    };
  }

  if (routed.routeClass === "answer") {
    return {
      routeClass: "answer",
      negativeCase: "none",
      readTools: routed.readTools?.map((tool) => tool.id),
      answer: { message: routed.answer ?? "A declared read tool will answer this request." },
    };
  }

  if (routed.routeClass === "clarification") {
    return {
      routeClass: "clarification",
      negativeCase: "clarification",
      clarification: { missing: ["target"], message: routed.clarification },
    };
  }

  return {
    routeClass: "refusal/handoff",
    negativeCase: "refusal",
    refusal: { reasonCode: "deterministic_refusal", message: routed.refusal },
  };
}

function resolve(fixture: Fixture) {
  const given = fixture.given as {
    posturePreset: PolicyInputs["posture"];
    surfaceId: string;
    proposed: { kind: "action" | "chain"; steps: ProposedStep[] };
    sessionContext?: Record<string, unknown>;
    stickyGrants?: Array<{
      grantId: string;
      subject: string;
      effect: ScopedGrant["grantedMode"];
      expires: string;
    }>;
  };
  const harness = createHarness(Object.values(surfaceMeta).map((surface) => surface.id));
  const actions = given.proposed.steps.map((step) =>
    harness.registry.requireAction(step.actionId),
  );
  const session = given.sessionContext ?? {};
  const policyInputs: PolicyInputs = {
    posture: given.posturePreset,
    currentSurface: given.surfaceId,
    overrides: STEERING_POLICY_OVERRIDES,
    grants: (given.stickyGrants ?? []).map(toScopedGrant),
    allowGrantsToRaiseAutonomy: true,
    userMinimumMode: isAutonomyMode(session.userMinimumMode)
      ? session.userMinimumMode
      : undefined,
    recordable: session.recordable !== false,
    now: fixedNow,
    availability: {
      isActionAvailableOnSurface: (actionId, surfaceId) =>
        session.actionUnavailable === true
          ? false
          : harness.registry.isActionAvailableOnSurface(actionId, surfaceId),
    },
  };
  const decision =
    given.proposed.kind === "action"
      ? resolveActionPolicy(actions[0], policyInputs)
      : resolveChainPolicy(actions, policyInputs);

  return {
    negativeCase: decision.finalMode === "Refuse / hand off" ? "policy-denial" : "none",
    chainMode: decision.chainLevelMode ?? decision.finalMode,
    steps: given.proposed.steps.map((step, index) => ({
      stepId: step.stepId,
      actionId: step.actionId,
      resolvedMode: decision.perActionModes[index]?.mode,
      reasonCodes: (decision.perActionModes[index]?.rationale.reasonCodes ?? []).map(
        normalizeReasonCode,
      ),
    })),
    boundaries: decision.requiredGate
      ? {
          executedPrefixThroughStepId:
            decision.executedPrefixEndIndex !== undefined &&
            decision.executedPrefixEndIndex >= 0
              ? given.proposed.steps[decision.executedPrefixEndIndex]?.stepId
              : undefined,
          heldSuffixFromStepId:
            decision.heldSuffixStartIndex !== undefined
              ? given.proposed.steps[decision.heldSuffixStartIndex]?.stepId
              : undefined,
          requiredGate: normalizeReasonCode(decision.requiredGate.mode),
        }
      : undefined,
    denial:
      decision.finalMode === "Refuse / hand off"
        ? {
            reasonCode: normalizeReasonCode(
              decision.rationale.reasonCodes.at(-1) ?? "policy_refused",
            ),
            message: decision.refusalReason ?? "Policy refused the proposed action.",
          }
        : undefined,
    rationaleText: decision.rationale.reasonCodes.join("\n"),
  };
}

async function execute(fixture: Fixture) {
  const given = fixture.given as {
    startSurfaceId: string;
    chain: Array<ProposedStep & { targetSurfaceId: string; requiresCapabilities?: string[] }>;
    registrationScenario: {
      targetSurfaceId: string;
      timeoutMs: number;
      registersAtMs?: number;
      missingCapabilities?: string[];
    };
    policyContext?: Record<string, unknown>;
  };
  const scenario = given.registrationScenario;
  const harness = createHarness([given.startSurfaceId]);
  const engine = new ExecutionEngine({
    registry: harness.registry,
    ledger: harness.ledger,
    snapshotStore: harness.snapshotStore,
    surfaceReadiness: readinessFor(harness.registry, scenario),
    approvalHook: async () => ({ status: "approved", reason: "eval_auto_approve" }),
    now: () => fixedNow,
  });
  const run = engine.executeChain({
    intent: "eval cross-surface chain",
    surfaceId: given.startSurfaceId,
    posture: "creative-tool",
    overrides: STEERING_POLICY_OVERRIDES,
    steps: given.chain.map((step) => ({
      stepId: step.stepId,
      actionId: step.actionId,
      params: step.params ?? {},
      targetSurfaceId: step.targetSurfaceId,
      surfaceTimeoutMs: scenario.timeoutMs,
    })),
  });
  const result = await run.done;
  const record = run.getRecord();
  const failureCode = result.failure?.code;
  const preservedUndoStepIds = record.steps
    .filter((step) => step.status === "succeeded" && "handleId" in step.undo)
    .map((step) => step.stepId);
  const notExecutedStepIds = record.steps
    .filter((step) => step.status === "failed" || step.status === "skipped")
    .map((step) => step.stepId);
  const prefixUndo =
    result.status === "failed" && given.policyContext?.undoAfterFailure === true
      ? await run.undoAll()
      : undefined;
  const navigation = given.chain.find((step) => step.actionId === "nav.open_surface");
  const continuation = given.chain.find(
    (step) =>
      step.targetSurfaceId === scenario.targetSurfaceId && step.actionId !== "nav.open_surface",
  );
  const sequence: Array<Record<string, unknown>> = [];
  if (navigation) {
    sequence.push({
      kind: "navigate",
      stepId: navigation.stepId,
      actionId: navigation.actionId,
      surfaceId: scenario.targetSurfaceId,
    });
  }
  sequence.push({
    kind: "await-surface-registration",
    surfaceId: scenario.targetSurfaceId,
    timeoutMs: scenario.timeoutMs,
  });
  sequence.push({
    kind: "await-capabilities",
    surfaceId: scenario.targetSurfaceId,
    capabilityIds:
      continuation?.requiresCapabilities ?? (continuation ? [continuation.actionId] : []),
    timeoutMs: scenario.timeoutMs,
  });
  if (result.status === "succeeded" && continuation) {
    sequence.push({
      kind: "continue",
      stepId: continuation.stepId,
      actionId: continuation.actionId,
      surfaceId: scenario.targetSurfaceId,
    });
  } else if (failureCode) {
    sequence.push({
      kind:
        failureCode === "surface_readiness_timeout"
          ? "fail-timeout"
          : "fail-capability-unavailable",
      stepId: continuation?.stepId,
      actionId: continuation?.actionId,
      surfaceId: scenario.targetSurfaceId,
      timeoutMs: scenario.timeoutMs,
    });
    sequence.push({ kind: "preserve-undo-prefix" }, { kind: "stop-suffix" });
  }
  return {
    negativeCase:
      failureCode === "surface_readiness_timeout"
        ? "timeout-failure"
        : failureCode === "capability_unavailable"
          ? "capability-unavailable"
          : "none",
    sequence,
    failure: result.failure
      ? { reasonCode: failureCode, message: result.failure.message }
      : undefined,
    preservedUndoStepIds,
    notExecutedStepIds,
    prefixUndo,
  };
}

async function undo(fixture: Fixture) {
  const given = fixture.given as {
    executed: {
      steps: ReversibilityStep[];
      ledgerState?: { surfaceId?: string; posturePreset?: PolicyInputs["posture"] };
    };
    undoRequest: {
      scope: "single-step" | "chain-executed-scope" | "aggregate-chain";
      targetStepIds?: string[];
    };
  };
  const surfaceId = given.executed.ledgerState?.surfaceId ?? "intercepts";
  const harness = createHarness(surfaceMeta.map((surface) => surface.id));
  const engine = new ExecutionEngine({
    registry: harness.registry,
    ledger: harness.ledger,
    snapshotStore: harness.snapshotStore,
    approvalHook: async () => ({ status: "approved", reason: "eval_auto_approve" }),
    now: () => fixedNow,
  });
  const successful = given.executed.steps.filter((step) => step.status === "succeeded");
  const run = engine.executeChain({
    intent: "eval undo setup",
    surfaceId,
    posture: given.executed.ledgerState?.posturePreset ?? "creative-tool",
    overrides: STEERING_POLICY_OVERRIDES,
    steps: successful.map((step) => ({
      stepId: step.stepId,
      actionId: step.actionId,
      params: step.params ?? {},
      targetSurfaceId: surfaceForAction(step.actionId, surfaceId),
    })),
  });
  const setup = await run.done;
  if (setup.status !== "succeeded")
    throw new Error(`Undo setup failed: ${setup.failure?.message ?? setup.status}`);
  const record = run.getRecord();
  for (const expected of successful.filter((step) => step.undoHandleStatus === "superseded")) {
    const actual = record.steps.find((step) => step.stepId === expected.stepId);
    if (actual && "handleId" in actual.undo)
      harness.ledger.supersedeUndoHandle(actual.undo.handleId, "eval_superseded");
  }
  const undoContext: ActionExecutionContext = {
    registry: harness.registry,
    surfaceId,
    snapshotStore: harness.snapshotStore,
    now: () => fixedNow,
  };

  if (given.undoRequest.scope === "single-step") {
    const stepId = given.undoRequest.targetStepIds?.[0];
    const step = record.steps.find((candidate) => candidate.stepId === stepId);
    if (!step || !("handleId" in step.undo)) return refusedUndo(stepId);
    const result = await runUndoHandle(harness.ledger, step.undo, undoContext);
    if (result.status === "succeeded") {
      return {
        negativeCase: "none",
        undoOutcome:
          step.undo.mechanism === "runtime_snapshot" ? "snapshot-restored" : "inverse-applied",
        order: [step.stepId],
        stepResults: [
          {
            stepId: step.stepId,
            result:
              step.undo.mechanism === "runtime_snapshot"
                ? "snapshot-restored"
                : "inverse-applied",
          },
        ],
      };
    }
    return {
      negativeCase: "undo-refusal",
      undoOutcome: "failed-with-disclosure",
      order: [],
      stepResults: [{ stepId: stepId, result: "undo-failed" }],
      disclosure: {
        reasonCode: result.status === "superseded" ? "undo_superseded" : "undo_failed",
        message: result.errorSummary ?? "Undo failed.",
      },
    };
  }

  const result = await undoAll(harness.ledger, record.recordId, undoContext, {
    allowPartial: given.undoRequest.scope !== "aggregate-chain",
  });
  const settled = run.getRecord();
  return {
    negativeCase:
      result.status === "partial"
        ? "partial-undo"
        : result.status === "refused"
          ? "undo-refusal"
          : "none",
    undoOutcome:
      result.status === "succeeded"
        ? "undo-all-succeeded"
        : result.status === "partial"
          ? "partial-undo-with-disclosure"
          : "refused-with-disclosure",
    order: settled.steps
      .filter((step) => "handleId" in step.undo && step.undo.status === "succeeded")
      .sort((left, right) => right.order - left.order)
      .map((step) => step.stepId),
    stepResults: given.executed.steps.map((expected) => undoStepResult(expected, settled)),
    disclosure: result.disclosure
      ? {
          reasonCode: result.status === "refused" ? "undo_refused" : "partial_undo",
          message: result.disclosure,
        }
      : undefined,
  };
}

async function context(fixture: Fixture) {
  const given = fixture.given as {
    surfaceId: string;
    readToolCalls?: Array<{ id: string; params: Record<string, unknown> }>;
  };
  const harness = createHarness([given.surfaceId]);
  const facts = await Promise.all(
    harness.registry
      .getLiveFacts(given.surfaceId)
      .map(async (declaration) => ({
        id: declaration.id,
        values: await declaration.publish(),
      })),
  );
  const readTools = await Promise.all(
    (given.readToolCalls ?? []).map(async (call) => {
      const readTool = harness.registry
        .getLiveReadTools(given.surfaceId)
        .find((candidate) => candidate.id === call.id);
      if (!readTool)
        throw new Error(`Read tool "${call.id}" is not live on ${given.surfaceId}.`);
      return {
        id: readTool.id,
        result: await readTool.query(readTool.params.parse(call.params), {
          surfaceId: given.surfaceId,
        }),
      };
    }),
  );
  return { facts, readTools };
}

function createHarness(liveSurfaces: string[]) {
  const state = new Map<string, unknown>();
  const snapshotStore: StateSnapshotAdapter = {
    capture: (keys) => ({
      capturedAt: fixedNow.toISOString(),
      keys: [...keys],
      values: Object.fromEntries(keys.map((key) => [key, clone(state.get(key))])),
    }),
    restore: (snapshot) => {
      snapshot.keys.forEach((key) => state.set(key, clone(snapshot.values[key])));
    },
  };
  const registry = new CapabilityRegistry({
    actions: actionMeta.map((meta) =>
      defineAction({
        ...meta,
        execute: async (params: unknown, context: ActionExecutionContext) =>
          executeMetaAction(meta.id, meta.writes, state, params, context),
        ...(meta.reversibility.kind === "undoable"
          ? { undo: async (input: ActionUndoInput) => undoMetaAction(state, input) }
          : {}),
      }),
    ),
    readTools: readToolMeta.map((meta) =>
      defineReadTool({ ...meta, query: async (params) => readToolResult(meta.id, params) }),
    ),
    facts: factsMeta.map((meta) =>
      defineFacts({
        ...meta,
        publish: () => validateFactsSnapshot(meta, factsSnapshot(meta.id)),
      }),
    ),
    surfaces: surfaceMeta.map((surface) => ({ ...surface })),
  });
  liveSurfaces.forEach((surface) => registry.registerSurface(surface));
  return { registry, ledger: new InMemoryLedger(() => fixedNow), snapshotStore };
}

async function executeMetaAction(
  actionId: string,
  writes: readonly string[],
  state: Map<string, unknown>,
  params: unknown,
  context: ActionExecutionContext,
) {
  if (actionId === "nav.open_surface") {
    const surface = (params as { surface: string }).surface;
    return { kind: "navigate", surface, priorSurface: context.surfaceId };
  }
  const prior = Object.fromEntries(writes.map((key) => [key, clone(state.get(key))]));
  writes.forEach((key) => state.set(key, clone(params)));
  return { prior, actionId };
}

async function undoMetaAction(state: Map<string, unknown>, input: ActionUndoInput) {
  const result = input.result as { prior?: Record<string, unknown> } | undefined;
  Object.entries(result?.prior ?? {}).forEach(([key, value]) => state.set(key, clone(value)));
}

function readinessFor(
  registry: CapabilityRegistry,
  scenario: { targetSurfaceId: string; registersAtMs?: number; missingCapabilities?: string[] },
): SurfaceReadiness {
  return {
    async awaitReady(request) {
      if (scenario.registersAtMs === undefined)
        return {
          ok: false,
          targetSurfaceId: request.targetSurfaceId,
          reason: "timeout",
          missingActionIds: request.actionIds,
        };
      registry.registerSurface(scenario.targetSurfaceId);
      const missing = scenario.missingCapabilities ?? [];
      if (missing.length > 0)
        return {
          ok: false,
          targetSurfaceId: request.targetSurfaceId,
          reason: "capability_unavailable",
          missingActionIds: missing,
        };
      return { ok: true, targetSurfaceId: request.targetSurfaceId };
    },
  };
}

function factsSnapshot(id: string): Record<string, unknown> {
  if (id === "intercepts.facts") {
    return {
      "view.current": "kanban",
      "layout.current": "funnel",
      "counts.by_temperature": {
        new: 2,
        alerted: 1,
        digested: 0,
        applied: 1,
        dismissed: 0,
        archived: 0,
      },
      "counts.by_funnel_stage": {
        saved: 0,
        applied: 1,
        interviewing: 0,
        offer: 0,
        rejected: 0,
      },
      "counts.total_pipeline": 4,
      "counts.total_manual": 1,
      "opportunities.top": [
        { id: "job_001", title: "Product Manager", company: "Acme", score: 9 },
      ],
      "filters.active": { status: [], route: [], query: null },
      "poll.last_at": null,
    };
  }
  throw new Error(`No eval facts snapshot for ${id}.`);
}

function readToolResult(id: string, params: unknown): unknown {
  if (id === "jobs.list_opportunities") {
    return {
      opportunities: [
        {
          id: "job_001",
          title: "Product Manager",
          company: "Acme",
          score: 9,
          route: "instant",
        },
      ],
      limit: (params as { limit: number }).limit,
    };
  }
  return { id, params };
}

function surfaceForAction(actionId: string, fallback: string): string {
  return surfaceMeta.find((surface) => surface.capabilities.includes(actionId))?.id ?? fallback;
}

function toScopedGrant(grant: {
  grantId: string;
  subject: string;
  effect: ScopedGrant["grantedMode"];
  expires: string;
}): ScopedGrant {
  return {
    id: grant.grantId,
    actionIds: [grant.subject.replace(/^action:/, "")],
    expiresAt: grant.expires,
    issuer: "eval",
    subject: grant.subject,
    grantedMode: grant.effect,
  };
}

function undoStepResult(
  expected: ReversibilityStep,
  record: ReturnType<InMemoryLedger["requireRecord"]>,
) {
  const step = record.steps.find((candidate) => candidate.stepId === expected.stepId);
  if (step?.status === "undone")
    return {
      stepId: expected.stepId,
      result:
        "handleId" in step.undo && step.undo.mechanism === "runtime_snapshot"
          ? "snapshot-restored"
          : "inverse-applied",
    };
  if (!step || !("handleId" in step.undo))
    return { stepId: expected.stepId, result: "not-undoable" };
  return { stepId: expected.stepId, result: "undo-failed" };
}

function refusedUndo(stepId: string | undefined) {
  return {
    negativeCase: "undo-refusal",
    undoOutcome: "refused-with-disclosure",
    order: [],
    stepResults: stepId ? [{ stepId, result: "not-undoable" }] : [],
    disclosure: { reasonCode: "undo_refused", message: "Undo scope has no executable handle." },
  };
}

function isAutonomyMode(value: unknown): value is NonNullable<PolicyInputs["userMinimumMode"]> {
  return [
    "Instant execution",
    "Optimistic chain",
    "Gated suffix",
    "Plan preview",
    "Step-gated",
    "Refuse / hand off",
  ].includes(String(value));
}

function normalizeReasonCode(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "") || "reason"
  );
}

function clone<T>(value: T): T {
  return value === undefined || value === null
    ? value
    : (JSON.parse(JSON.stringify(value)) as T);
}
