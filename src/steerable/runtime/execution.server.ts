import {
  DEFAULT_SURFACE_READINESS_TIMEOUT_MS,
  ExecutionEngine,
  type ActionLedger,
  type ActionStepRecord,
  type ApprovalRequest,
  type ChainExecutionResult,
  type PolicyDecision,
  type SteeringInvocationRecord,
  type CapabilityRegistry,
} from "@steerable/core";
import { getSteeringAutonomy } from "@/core/settings";
import { DbActionLedger } from "@/steerable/ledger";
import { undoInvocation } from "@/steerable/ledger/undo-service";
import {
  assertGrantableAction,
  buildPolicyInputs,
  issueGrant,
  listActiveGrants,
  resolveSteeringChain,
} from "@/steerable/policy.server";
import { synthesizeAnswer, type RoutedAction, type SteeringRoute } from "@/steerable/router";
import { createTrackerSnapshotAdapter } from "@/steerable/snapshot.server";
import type { HeldGateCopy, PlanStep, SteeringStepStatus, SteeringStreamEvent } from "./events";

export type EmitSteeringEvent = (event: SteeringStreamEvent) => void;

export type ExecutionPath =
  | "answer"
  | "direct"
  | "chain"
  | "held"
  | "workflow_loop"
  | "clarification"
  | "refusal"
  | "read_only";

export function selectExecutionPath(
  route: SteeringRoute,
  policy?: Pick<PolicyDecision, "finalMode">,
): ExecutionPath {
  if (route.routeClass === "answer") return "answer";
  if (route.routeClass === "clarification") return "clarification";
  if (route.routeClass === "refusal") return "refusal";
  if (route.routeClass === "workflow_loop") return "workflow_loop";
  if (policy?.finalMode === "Read-only" || policy?.finalMode === "Refuse / hand off") {
    return policy.finalMode === "Read-only" ? "read_only" : "refusal";
  }
  if (policy && ["Gated suffix", "Plan preview", "Step-gated"].includes(policy.finalMode)) {
    return "held";
  }
  return route.routeClass === "single_action" ? "direct" : "chain";
}

export interface ExecuteRouteOptions {
  route: SteeringRoute;
  message: string;
  surfaceId: string;
  registry: CapabilityRegistry;
  ledger: DbActionLedger;
  emit: EmitSteeringEvent;
}

export async function executeRoutedIntent(options: ExecuteRouteOptions): Promise<void> {
  const { route } = options;
  if (route.directive?.kind === "undo") {
    await executeUndoDirective(options);
    return;
  }
  if (route.routeClass === "answer") {
    await recordReadOnly(options, "answer", await answerFromRoute(route, options));
    return;
  }
  if (route.routeClass === "clarification") {
    await recordReadOnly(
      options,
      "clarification",
      route.clarification ?? "What should I clarify?",
    );
    return;
  }
  if (route.routeClass === "refusal") {
    await recordReadOnly(
      options,
      "refusal",
      route.refusal ?? "That request is outside the available actions.",
    );
    return;
  }
  const actions = route.actions ?? [];
  if (actions.length === 0)
    throw new Error("The router selected an action path without any actions.");
  await executeActionProposal(options, actions);
}

export async function executeActionProposal(
  options: Omit<ExecuteRouteOptions, "route"> & { route?: SteeringRoute },
  actions: RoutedAction[],
): Promise<{ result: ChainExecutionResult; held?: ApprovalRequest }> {
  const { ledger, registry, surfaceId, emit, message } = options;
  const crossSurface = findCrossSurfaceBoundary(actions, surfaceId, registry);
  if (crossSurface) {
    return executeCrossSurfaceProposal(options, actions, crossSurface);
  }
  const policyContext = await loadPolicyContext(surfaceId, registry);
  const declarations = actions.map((proposal) => registry.requireAction(proposal.id));
  // Resolve once for path selection and UI semantics. ExecutionEngine resolves
  // again immediately before dispatch; this is not an authorization cache.
  const decision = resolveSteeringChain(declarations, policyContext);
  const path = selectExecutionPath(
    options.route ?? {
      routeClass: actions.length === 1 ? "single_action" : "action_chain",
      source: "deterministic",
      actions,
    },
    decision,
  );
  emit({
    type: "message",
    kind: "note",
    text:
      path === "held"
        ? "Review required at the policy boundary."
        : actions.length === 1
          ? "Executing one declared action."
          : `Executing ${actions.length} declared actions.`,
  });

  let held: ApprovalRequest | undefined;
  const existingRecordIds = new Set(ledger.getRecords().map((record) => record.recordId));
  const stopWatching = watchLedger(
    ledger,
    registry,
    emit,
    (recordId) => !existingRecordIds.has(recordId),
  );
  const engine = new ExecutionEngine({
    registry: withPreExecutionLedgerBarrier(registry, ledger),
    ledger,
    snapshotStore: createTrackerSnapshotAdapter(),
    approvalHook: async (request) => {
      held = request;
      throw new HeldBoundarySignal();
    },
  });
  try {
    const run = engine.executeChain({
      intent: message,
      surfaceId,
      steps: actions.map((action) => ({
        // steering_steps.step_id is globally unique in the durable schema,
        // not merely invocation-local.
        stepId: `step_${globalThis.crypto.randomUUID()}`,
        actionId: action.id,
        params: action.params,
      })),
      ...buildPolicyInputs(policyContext),
    });
    emit({ type: "invocation", invocationId: run.recordId, record: run.getRecord() });
    const result = await run.done;
    if (held) {
      emit(heldEvent(held, registry));
      emit({
        type: "done",
        invocationId: held.recordId,
        mutated: result.record.steps.some((step) => step.status === "succeeded"),
      });
    } else {
      if (result.status === "failed" || result.status === "refused") {
        emit({
          type: "error",
          message: result.failure?.message ?? "Policy prevented execution.",
          invocationId: result.recordId,
        });
      } else {
        emit({
          type: "done",
          invocationId: result.recordId,
          mutated: result.record.steps.some((step) => step.status === "succeeded"),
        });
      }
    }
    return { result, held };
  } finally {
    stopWatching();
  }
}

interface CrossSurfaceBoundary {
  boundary: number;
  targetSurfaceId: string;
}

async function executeCrossSurfaceProposal(
  options: Omit<ExecuteRouteOptions, "route"> & { route?: SteeringRoute },
  actions: RoutedAction[],
  crossSurface: CrossSurfaceBoundary,
): Promise<{ result: ChainExecutionResult; held?: ApprovalRequest }> {
  const { ledger, registry, surfaceId, emit, message } = options;
  const compiled = actions.map((proposal) => {
    const action = registry.requireAction(proposal.id);
    return {
      stepId: `step_${globalThis.crypto.randomUUID()}`,
      action,
      params: registry.validateActionParams(action, proposal.params),
    };
  });
  const record = ledger.createInvocation({
    surfaceRef: surfaceId,
    intent: { text: message },
    steps: compiled.map((step) => ({
      stepId: step.stepId,
      actionId: step.action.id,
      params: step.params,
      writes: step.action.writes,
      sensitive: step.action.effects.sensitive,
    })),
  });
  const existingRecordIds = new Set(
    ledger
      .getRecords()
      .filter((candidate) => candidate.recordId !== record.recordId)
      .map((candidate) => candidate.recordId),
  );
  const stopWatching = watchLedger(
    ledger,
    registry,
    emit,
    (recordId) => recordId === record.recordId && !existingRecordIds.has(recordId),
  );
  emit({ type: "invocation", invocationId: record.recordId, record });
  emit({
    type: "message",
    kind: "note",
    text: `Executing the eligible prefix, then continuing on ${crossSurface.targetSurfaceId}.`,
  });

  const policyContext = await loadPolicyContext(surfaceId, registry);
  const plannedSurfaces = plannedStepSurfaces(actions, surfaceId, registry);
  const decision = resolveSteeringChain(
    compiled.map((step) => step.action),
    {
      ...policyContext,
      availability: {
        isActionAvailableOnSurface: (actionId) =>
          plannedSurfaces.some(
            (planned, index) =>
              actions[index]?.id === actionId &&
              registry.isCapabilityOnSurface(actionId, planned) &&
              registry
                .requireAction(actionId)
                .preconditions.every(
                  (token) =>
                    token === `surface:${planned}` || registry.isPreconditionSatisfied(token),
                ),
          ),
      },
    },
  );
  ledger.appendPolicyDecision(record.recordId, decision);

  try {
    if (decision.finalMode === "Read-only" || decision.finalMode === "Refuse / hand off") {
      markStepsNotExecuted(ledger, record.recordId, record.steps, {
        status: "skipped",
        code: "policy_refused",
        summary: decision.refusalReason ?? "Policy prevented this cross-surface chain.",
      });
      const result = chainResult(record, "refused", {
        code: "policy_refused",
        message: decision.refusalReason ?? "Policy prevented this cross-surface chain.",
      });
      emit({ type: "error", invocationId: record.recordId, message: result.failure!.message });
      return { result };
    }

    if (decision.finalMode === "Plan preview") {
      const held = holdForPolicy(ledger, record, record.steps, decision, 0, registry);
      emit(heldEvent(held, registry));
      emit({ type: "done", invocationId: record.recordId, mutated: false });
      return { result: chainResult(record, "failed"), held };
    }

    const prefix = record.steps.slice(0, crossSurface.boundary);
    const run = await runPersistedSteps({
      record,
      steps: prefix,
      surfaceId,
      ledger,
      registry,
      policyContext,
      approval: "capture",
    });
    if (run.held) {
      emit(heldEvent(run.held, registry));
      emit({
        type: "done",
        invocationId: record.recordId,
        mutated: record.steps.some((step) => step.status === "succeeded"),
      });
      return { result: run.result, held: run.held };
    }
    if (run.result.status === "failed" || run.result.status === "refused") {
      markStepsNotExecuted(ledger, record.recordId, record.steps.slice(crossSurface.boundary), {
        status: "skipped",
        code: "prefix_failed",
        summary: "The cross-surface suffix was not executed because its prefix failed.",
      });
      emit({
        type: "error",
        invocationId: record.recordId,
        message: run.result.failure?.message ?? "The eligible prefix failed.",
      });
      return { result: run.result };
    }

    holdCrossSurface(
      ledger,
      record,
      record.steps.slice(crossSurface.boundary),
      crossSurface.targetSurfaceId,
    );
    await ledger.flush();
    emit({
      type: "cross_surface",
      invocationId: record.recordId,
      status: "waiting",
      targetSurfaceId: crossSurface.targetSurfaceId,
      timeoutMs: DEFAULT_SURFACE_READINESS_TIMEOUT_MS,
      message: `Waiting for ${crossSurface.targetSurfaceId} to register before continuing.`,
    });
    emit({
      type: "done",
      invocationId: record.recordId,
      mutated: record.steps.some((step) => step.status === "succeeded"),
    });
    return { result: chainResult(record, "succeeded") };
  } finally {
    stopWatching();
  }
}

export async function resumeHeldInvocation(options: {
  invocationId: string;
  decision: "approve" | "decline";
  grant?: boolean;
  ledger: DbActionLedger;
  registry: CapabilityRegistry;
  emit: EmitSteeringEvent;
}): Promise<void> {
  const { ledger, registry, emit, invocationId } = options;
  const record = ledger.getRecord(invocationId);
  if (!record) throw new Error(`Unknown held invocation "${invocationId}".`);
  if (record.approval.status !== "pending") {
    throw new Error(`Invocation "${invocationId}" is not awaiting approval.`);
  }
  if (record.approval.reason === "cross-surface") {
    throw new Error("This invocation is awaiting destination surface readiness, not approval.");
  }
  const held = record.steps.filter((step) => step.status === "held");
  if (held.length === 0) throw new Error("The pending invocation has no held steps.");

  if (options.decision === "decline") {
    ledger.setApproval(invocationId, {
      status: "declined",
      gateId: record.approval.gateId,
      actionIds: held.map((step) => step.actionId),
      reason: "operator_declined",
    });
    for (const step of held) {
      ledger.updateStep(invocationId, step.stepId, {
        status: "skipped",
        undo: { noUndoReason: "operator_declined" },
        executionResult: {
          ok: false,
          errorCode: "operator_declined",
          errorSummary: "The operator declined this held step.",
        },
      });
      emit({
        type: "step",
        invocationId,
        stepId: step.stepId,
        actionId: step.actionId,
        title: registry.getAction(step.actionId)?.title ?? step.actionId,
        status: "declined",
      });
    }
    emit({
      type: "done",
      invocationId,
      mutated: record.steps.some((step) => step.status === "succeeded"),
    });
    return;
  }

  const surfaceId = currentSurfaceForRecord(record);
  registry.registerSurface(surfaceId);
  const declarations = validatePersistedSteps(held, surfaceId, registry);
  let policyContext = await loadPolicyContext(surfaceId, registry);
  let policy = resolveSteeringChain(declarations, {
    ...policyContext,
    availability: plannedAvailability(held, surfaceId, registry),
  });
  if (policy.finalMode === "Read-only" || policy.finalMode === "Refuse / hand off") {
    throw new Error(policy.refusalReason ?? "Policy no longer permits the held work.");
  }
  if (options.grant) {
    const unique = [...new Set(declarations.map((action) => action.id))];
    if (unique.length !== 1)
      throw new Error("A session grant can only cover one repeated action.");
    assertGrantableAction(declarations[0]);
    await issueGrant({ subjectActionId: unique[0], surfaceId });
    policyContext = await loadPolicyContext(surfaceId, registry);
    policy = resolveSteeringChain(declarations, {
      ...policyContext,
      availability: plannedAvailability(held, surfaceId, registry),
    });
  }
  // Explicit preflight. The engine repeats this policy resolution before any
  // executor, so changes between hold and approval cannot inherit old authority.
  if (policy.finalMode === "Read-only" || policy.finalMode === "Refuse / hand off") {
    throw new Error(policy.refusalReason ?? "Policy no longer permits the held work.");
  }

  ledger.setApproval(invocationId, {
    status: "approved",
    gateId: record.approval.gateId,
    actionIds: held.map((step) => step.actionId),
    reason: "operator_approved",
  });
  for (const step of held) ledger.updateStep(invocationId, step.stepId, { status: "proposed" });
  const stopWatching = watchLedger(
    ledger,
    registry,
    emit,
    (recordId) => recordId === invocationId,
  );
  try {
    await continuePersistedSteps({
      record,
      steps: held,
      surfaceId,
      ledger,
      registry,
      emit,
      policyContext,
      policyApproval: true,
    });
  } finally {
    stopWatching();
  }
}

export type CrossSurfaceResumeMode = "registered" | "timeout" | "canceled" | "retry";

export async function resumeCrossSurfaceInvocation(options: {
  invocationId: string;
  mode: CrossSurfaceResumeMode;
  surfaceRegistered?: string;
  ledger: DbActionLedger;
  registry: CapabilityRegistry;
  emit: EmitSteeringEvent;
  now?: () => Date;
}): Promise<void> {
  const { invocationId, ledger, registry, emit } = options;
  const record = ledger.getRecord(invocationId);
  if (!record) throw new Error(`Unknown continuation invocation "${invocationId}".`);

  if (options.mode === "retry") {
    await retryCrossSurfaceInvocation(options, record);
    return;
  }
  if (record.approval.status !== "pending" || record.approval.reason !== "cross-surface") {
    // Idempotent duplicate handling (2026-07-11 browser E2E): the persistent
    // panel can fire resume twice for one boundary (registration callback +
    // the wait timer's second registration event). ONLY a successfully
    // consumed continuation (approval approved, all steps settled) gets the
    // no-op acknowledgement — a failed/expired boundary still requires the
    // explicit retry (SA-EXEC-176) and keeps erroring below.
    const allSettled =
      record.approval.status === "approved" &&
      record.steps.every((step) =>
        ["succeeded", "failed", "skipped", "undone", "canceled"].includes(step.status),
      );
    if (allSettled) {
      emit({
        type: "message",
        kind: "note",
        text: "Continuation already completed; nothing to resume.",
      });
      emit({
        type: "done",
        invocationId,
        mutated: record.steps.some((step) => step.status === "succeeded"),
      });
      return;
    }
    throw new Error(
      `Invocation "${invocationId}" is not awaiting a cross-surface continuation. Retry is required after a failed boundary.`,
    );
  }
  const held = record.steps.filter((step) => step.status === "held");
  if (held.length === 0) throw new Error("The continuation has no persisted held steps.");
  const targetSurfaceId = continuationTarget(record, registry);
  const priorPolicyApproval = crossSurfacePolicyWasApproved(record);

  if (options.mode === "timeout") {
    failCrossSurface({
      record,
      steps: held,
      targetSurfaceId,
      code: "surface_readiness_timeout",
      message: `Destination surface "${targetSurfaceId}" did not register within ${DEFAULT_SURFACE_READINESS_TIMEOUT_MS} ms. The suffix was not executed.`,
      approvalStatus: "expired",
      ledger,
      registry,
      emit,
    });
    return;
  }
  if (options.mode === "canceled") {
    failCrossSurface({
      record,
      steps: held,
      targetSurfaceId,
      code: "cross_surface_canceled",
      message: `Continuation to "${targetSurfaceId}" was canceled after navigation moved elsewhere. The suffix was not executed.`,
      approvalStatus: "canceled",
      ledger,
      registry,
      emit,
      canceled: true,
    });
    return;
  }

  const now = (options.now ?? (() => new Date()))();
  const heldAt = Date.parse(record.approval.updatedAt);
  if (
    !Number.isFinite(heldAt) ||
    now.getTime() >
      heldAt + DEFAULT_SURFACE_READINESS_TIMEOUT_MS + CROSS_SURFACE_EXPIRY_GRACE_MS
  ) {
    failCrossSurface({
      record,
      steps: held,
      targetSurfaceId,
      code: "cross_surface_expired",
      message: `The continuation for "${targetSurfaceId}" expired before readiness was reported. The suffix was not executed.`,
      approvalStatus: "expired",
      ledger,
      registry,
      emit,
    });
    return;
  }
  if (options.surfaceRegistered !== targetSurfaceId) {
    failCrossSurface({
      record,
      steps: held,
      targetSurfaceId,
      code: "cross_surface_wrong_destination",
      message: `Surface "${options.surfaceRegistered ?? "unknown"}" registered while the continuation required "${targetSurfaceId}". The suffix was not executed.`,
      approvalStatus: "canceled",
      ledger,
      registry,
      emit,
      canceled: true,
    });
    return;
  }

  registry.registerSurface(targetSurfaceId);
  let policyContext;
  try {
    const declarations = held.map((step) => {
      const action = registry.requireAction(step.actionId);
      registry.validateActionParams(action, step.params);
      if (!registry.isActionAvailableOnSurface(action.id, targetSurfaceId)) {
        throw new Error(
          `Held action "${action.id}" is not live with satisfied preconditions on ${targetSurfaceId}.`,
        );
      }
      return action;
    });
    policyContext = await loadPolicyContext(targetSurfaceId, registry);
    const policy = resolveSteeringChain(declarations, policyContext);
    if (policy.finalMode === "Read-only" || policy.finalMode === "Refuse / hand off") {
      throw new Error(policy.refusalReason ?? "Policy no longer permits the held suffix.");
    }
  } catch (error) {
    failCrossSurface({
      record,
      steps: held,
      targetSurfaceId,
      code: "destination_revalidation_failed",
      message: `Destination readiness failed: ${error instanceof Error ? error.message : String(error)} The suffix was not executed.`,
      approvalStatus: "expired",
      ledger,
      registry,
      emit,
    });
    return;
  }

  ledger.setApproval(invocationId, {
    status: "approved",
    gateId: record.approval.gateId,
    actionIds: held.map((step) => step.actionId),
    reason: "cross-surface-ready",
  });
  for (const step of held) {
    ledger.updateStep(invocationId, step.stepId, {
      status: "proposed",
      undo: { status: "pending_snapshot_capture" },
      executionResult: undefined,
    });
  }
  ledger.appendDisclosure(invocationId, {
    kind: "cross_surface_continue",
    message: `Destination "${targetSurfaceId}" reported ready; revalidated persisted suffix.`,
    stepIds: held.map((step) => step.stepId),
  });
  emit({
    type: "cross_surface",
    invocationId,
    status: "continuing",
    targetSurfaceId,
    timeoutMs: DEFAULT_SURFACE_READINESS_TIMEOUT_MS,
    message: `Continuing on ${targetSurfaceId} after readiness revalidation.`,
  });

  const stopWatching = watchLedger(
    ledger,
    registry,
    emit,
    (recordId) => recordId === invocationId,
  );
  try {
    await continuePersistedSteps({
      record,
      steps: held,
      surfaceId: targetSurfaceId,
      ledger,
      registry,
      emit,
      policyContext,
      policyApproval: priorPolicyApproval,
    });
  } finally {
    stopWatching();
  }
}

const CROSS_SURFACE_EXPIRY_GRACE_MS = 1000;

async function retryCrossSurfaceInvocation(
  options: Parameters<typeof resumeCrossSurfaceInvocation>[0],
  record: SteeringInvocationRecord,
): Promise<void> {
  const { ledger, registry, emit, invocationId } = options;
  if (record.approval.status === "pending" && record.approval.reason === "cross-surface") {
    throw new Error(`Invocation "${invocationId}" is already waiting for its destination.`);
  }
  const disclosure = [...record.disclosures]
    .reverse()
    .find(
      (candidate) =>
        candidate.kind === "cross_surface_failure" || candidate.kind === "cross_surface_wait",
    );
  const retrySteps = (disclosure?.stepIds ?? [])
    .map((stepId) => record.steps.find((step) => step.stepId === stepId))
    .filter((step): step is ActionStepRecord => Boolean(step));
  if (retrySteps.length === 0) {
    throw new Error("This invocation has no failed cross-surface suffix to retry.");
  }
  const targetSurfaceId = continuationTarget(record, registry);
  validatePersistedSteps(retrySteps, targetSurfaceId, registry);
  const policyContext = await loadPolicyContext(targetSurfaceId, registry);
  const policy = resolveSteeringChain(
    retrySteps.map((step) => registry.requireAction(step.actionId)),
    {
      ...policyContext,
      availability: plannedAvailability(retrySteps, targetSurfaceId, registry),
    },
  );
  if (policy.finalMode === "Read-only" || policy.finalMode === "Refuse / hand off") {
    throw new Error(policy.refusalReason ?? "Policy no longer permits retrying this suffix.");
  }

  for (const step of retrySteps) {
    ledger.updateStep(invocationId, step.stepId, {
      status: "held",
      undo: { status: "pending_snapshot_capture" },
      executionResult: undefined,
    });
  }
  holdCrossSurface(
    ledger,
    record,
    retrySteps,
    targetSurfaceId,
    crossSurfacePolicyWasApproved(record),
  );
  await ledger.flush();

  if (options.surfaceRegistered === targetSurfaceId) {
    await resumeCrossSurfaceInvocation({ ...options, mode: "registered" });
    return;
  }
  const target = registry.getSurface(targetSurfaceId);
  if (!target?.location?.path) {
    throw new Error(
      `Destination surface "${targetSurfaceId}" has no declared navigation path.`,
    );
  }
  emit({
    type: "navigation",
    invocationId,
    surface: targetSurfaceId,
    path: target.location.path,
    continuation: true,
    timeoutMs: DEFAULT_SURFACE_READINESS_TIMEOUT_MS,
  });
  emit({
    type: "cross_surface",
    invocationId,
    status: "waiting",
    targetSurfaceId,
    timeoutMs: DEFAULT_SURFACE_READINESS_TIMEOUT_MS,
    message: `Retrying the boundary; waiting for ${targetSurfaceId} to register.`,
  });
  emit({
    type: "done",
    invocationId,
    mutated: record.steps.some((step) => step.status === "succeeded"),
  });
}

async function continuePersistedSteps(options: {
  record: SteeringInvocationRecord;
  steps: ActionStepRecord[];
  surfaceId: string;
  ledger: DbActionLedger;
  registry: CapabilityRegistry;
  emit: EmitSteeringEvent;
  policyContext: Awaited<ReturnType<typeof loadPolicyContext>>;
  policyApproval: boolean;
}): Promise<void> {
  const { record, steps, surfaceId, ledger, registry, emit, policyContext } = options;
  const proposals = steps.map((step) => ({ id: step.actionId, params: step.params }));
  const crossSurface = findCrossSurfaceBoundary(proposals, surfaceId, registry);
  const executing = crossSurface ? steps.slice(0, crossSurface.boundary) : steps;
  const run = await runPersistedSteps({
    record,
    steps: executing,
    surfaceId,
    ledger,
    registry,
    policyContext,
    approval: options.policyApproval ? "approve" : "capture",
  });
  if (run.held) {
    emit(heldEvent(run.held, registry));
    emit({
      type: "done",
      invocationId: record.recordId,
      mutated: record.steps.some((step) => step.status === "succeeded"),
    });
    return;
  }
  if (run.result.status === "failed" || run.result.status === "refused") {
    if (crossSurface) {
      markStepsNotExecuted(ledger, record.recordId, steps.slice(crossSurface.boundary), {
        status: "skipped",
        code: "prefix_failed",
        summary: "The cross-surface suffix was not executed because its prefix failed.",
      });
    }
    emit({
      type: "error",
      invocationId: record.recordId,
      message: run.result.failure?.message ?? "Persisted work failed after revalidation.",
    });
    return;
  }
  if (crossSurface) {
    const held = steps.slice(crossSurface.boundary);
    holdCrossSurface(
      ledger,
      record,
      held,
      crossSurface.targetSurfaceId,
      options.policyApproval,
    );
    await ledger.flush();
    emit({
      type: "cross_surface",
      invocationId: record.recordId,
      status: "waiting",
      targetSurfaceId: crossSurface.targetSurfaceId,
      timeoutMs: DEFAULT_SURFACE_READINESS_TIMEOUT_MS,
      message: `Waiting for ${crossSurface.targetSurfaceId} to register before continuing.`,
    });
    emit({
      type: "done",
      invocationId: record.recordId,
      mutated: record.steps.some((step) => step.status === "succeeded"),
    });
    return;
  }
  emit({
    type: "done",
    invocationId: record.recordId,
    mutated: record.steps.some((step) => step.status === "succeeded"),
  });
}

async function runPersistedSteps(options: {
  record: SteeringInvocationRecord;
  steps: ActionStepRecord[];
  surfaceId: string;
  ledger: DbActionLedger;
  registry: CapabilityRegistry;
  policyContext: Awaited<ReturnType<typeof loadPolicyContext>>;
  approval: "capture" | "approve";
}): Promise<{ result: ChainExecutionResult; held?: ApprovalRequest }> {
  let held: ApprovalRequest | undefined;
  const engine = new ExecutionEngine({
    registry: withPreExecutionLedgerBarrier(options.registry, options.ledger),
    ledger: reuseInvocationLedger(options.ledger, options.record),
    snapshotStore: createTrackerSnapshotAdapter(),
    approvalHook: async (request) => {
      if (options.approval === "approve") {
        return {
          status: "approved" as const,
          approvedBy: "operator",
          reason: "resumed_approval",
        };
      }
      held = request;
      throw new HeldBoundarySignal();
    },
  });
  const result = await engine.executeChain({
    intent: options.record.intent.text ?? "Continue persisted steering invocation",
    surfaceId: options.surfaceId,
    steps: options.steps.map((step) => ({
      stepId: step.stepId,
      actionId: step.actionId,
      params: step.params,
    })),
    ...buildPolicyInputs(options.policyContext),
  }).done;
  return { result, held };
}

function findCrossSurfaceBoundary(
  actions: RoutedAction[],
  currentSurfaceId: string,
  registry: CapabilityRegistry,
): CrossSurfaceBoundary | undefined {
  let plannedSurfaceId = currentSurfaceId;
  for (let index = 0; index < actions.length; index += 1) {
    const proposal = actions[index];
    const action = registry.requireAction(proposal.id);
    registry.validateActionParams(action, proposal.params);
    if (!registry.isCapabilityOnSurface(action.id, plannedSurfaceId)) {
      throw new Error(
        `Action "${action.id}" is not declared on the planned surface "${plannedSurfaceId}".`,
      );
    }
    if (action.id !== "nav.open_surface") continue;
    const targetSurfaceId = (proposal.params as { surface?: unknown }).surface;
    if (typeof targetSurfaceId !== "string" || !registry.getSurface(targetSurfaceId)) {
      throw new Error("nav.open_surface must name one declared surface ID.");
    }
    plannedSurfaceId = targetSurfaceId;
    if (plannedSurfaceId !== currentSurfaceId && index + 1 < actions.length) {
      return { boundary: index + 1, targetSurfaceId: plannedSurfaceId };
    }
  }
  return undefined;
}

function plannedStepSurfaces(
  actions: RoutedAction[],
  currentSurfaceId: string,
  registry: CapabilityRegistry,
): string[] {
  let plannedSurfaceId = currentSurfaceId;
  return actions.map((proposal) => {
    const surfaceForStep = plannedSurfaceId;
    if (proposal.id === "nav.open_surface") {
      const target = (proposal.params as { surface?: unknown }).surface;
      if (typeof target !== "string" || !registry.getSurface(target)) {
        throw new Error("nav.open_surface must name one declared surface ID.");
      }
      plannedSurfaceId = target;
    }
    return surfaceForStep;
  });
}

function plannedAvailability(
  steps: ActionStepRecord[],
  currentSurfaceId: string,
  registry: CapabilityRegistry,
) {
  const proposals = steps.map((step) => ({ id: step.actionId, params: step.params }));
  const planned = plannedStepSurfaces(proposals, currentSurfaceId, registry);
  return {
    isActionAvailableOnSurface(actionId: string) {
      return steps.some((step, index) => {
        if (step.actionId !== actionId) return false;
        const action = registry.requireAction(actionId);
        return (
          registry.isCapabilityOnSurface(actionId, planned[index]) &&
          action.preconditions.every(
            (token) =>
              token === `surface:${planned[index]}` || registry.isPreconditionSatisfied(token),
          )
        );
      });
    },
  };
}

function validatePersistedSteps(
  steps: ActionStepRecord[],
  currentSurfaceId: string,
  registry: CapabilityRegistry,
) {
  const proposals = steps.map((step) => ({ id: step.actionId, params: step.params }));
  const planned = plannedStepSurfaces(proposals, currentSurfaceId, registry);
  return steps.map((step, index) => {
    const action = registry.requireAction(step.actionId);
    registry.validateActionParams(action, step.params);
    if (!registry.isCapabilityOnSurface(action.id, planned[index])) {
      throw new Error(`Held action "${action.id}" is no longer declared on ${planned[index]}.`);
    }
    const unsatisfied = action.preconditions.filter(
      (token) =>
        token !== `surface:${planned[index]}` && !registry.isPreconditionSatisfied(token),
    );
    if (unsatisfied.length > 0) {
      throw new Error(
        `Held action "${action.id}" has unsatisfied preconditions: ${unsatisfied.join(", ")}.`,
      );
    }
    return action;
  });
}

function holdCrossSurface(
  ledger: DbActionLedger,
  record: SteeringInvocationRecord,
  held: ActionStepRecord[],
  targetSurfaceId: string,
  policyApproved = false,
): void {
  for (const step of held) ledger.updateStep(record.recordId, step.stepId, { status: "held" });
  ledger.setApproval(record.recordId, {
    status: "pending",
    gateId: `cross_surface_${policyApproved ? "approved_" : ""}${record.recordId}_${held[0]?.order ?? 0}`,
    actionIds: held.map((step) => step.actionId),
    reason: "cross-surface",
  });
  ledger.appendDisclosure(record.recordId, {
    kind: "cross_surface_wait",
    message: `Cross-surface suffix is held for declared surface "${targetSurfaceId}".`,
    stepIds: held.map((step) => step.stepId),
  });
}

function crossSurfacePolicyWasApproved(record: SteeringInvocationRecord): boolean {
  return record.approval.gateId?.startsWith("cross_surface_approved_") === true;
}

function holdForPolicy(
  ledger: DbActionLedger,
  record: SteeringInvocationRecord,
  held: ActionStepRecord[],
  decision: PolicyDecision,
  boundary: number,
  registry: CapabilityRegistry,
): ApprovalRequest {
  for (const step of held) ledger.updateStep(record.recordId, step.stepId, { status: "held" });
  const gateId = `gate_${record.recordId}_${boundary}`;
  ledger.setApproval(record.recordId, {
    status: "pending",
    gateId,
    actionIds: held.map((step) => step.actionId),
    reason: "policy",
  });
  ledger.appendDisclosure(record.recordId, {
    kind: "held_suffix",
    message: `Held scope starts at step ${boundary + 1}.`,
    stepIds: held.map((step) => step.stepId),
  });
  return {
    gateId,
    recordId: record.recordId,
    mode: decision.requiredGate?.mode ?? decision.finalMode,
    heldSteps: held.map((step) => {
      const action = registry.requireAction(step.actionId);
      return {
        stepId: step.stepId,
        actionId: step.actionId,
        title: action.title,
        description: action.description,
        params: step.params,
      };
    }),
    rationale: decision.rationale,
    materialEffects: decision.rationale.declarationMetadata,
    undoImplications:
      "Completed reversible steps remain undoable; held steps have not executed.",
  };
}

function continuationTarget(
  record: SteeringInvocationRecord,
  registry: CapabilityRegistry,
): string {
  const navigation = [...record.steps].reverse().find((step) => {
    const result = step.executionResult?.result as
      | { kind?: string; surface?: string }
      | undefined;
    return step.status === "succeeded" && result?.kind === "navigate" && result.surface;
  });
  const target = (navigation?.executionResult?.result as { surface?: unknown } | undefined)
    ?.surface;
  if (typeof target !== "string" || !registry.getSurface(target)) {
    throw new Error("The persisted continuation has no declared navigation target.");
  }
  return target;
}

function currentSurfaceForRecord(record: SteeringInvocationRecord): string {
  const navigation = [...record.steps].reverse().find((step) => {
    const result = step.executionResult?.result as
      | { kind?: string; surface?: string }
      | undefined;
    return step.status === "succeeded" && result?.kind === "navigate" && result.surface;
  });
  const surface = (navigation?.executionResult?.result as { surface?: unknown } | undefined)
    ?.surface;
  return typeof surface === "string" ? surface : (record.surfaceRef ?? "intercepts");
}

function failCrossSurface(options: {
  record: SteeringInvocationRecord;
  steps: ActionStepRecord[];
  targetSurfaceId: string;
  code: string;
  message: string;
  approvalStatus: "expired" | "canceled";
  ledger: DbActionLedger;
  registry: CapabilityRegistry;
  emit: EmitSteeringEvent;
  canceled?: boolean;
}): void {
  const { record, steps, ledger, registry, emit } = options;
  ledger.setApproval(record.recordId, {
    status: options.approvalStatus,
    gateId: record.approval.gateId,
    actionIds: steps.map((step) => step.actionId),
    reason: options.code,
  });
  markStepsNotExecuted(ledger, record.recordId, steps, {
    status: options.canceled ? "canceled" : "failed",
    code: options.code,
    summary: options.message,
  });
  ledger.appendDisclosure(record.recordId, {
    kind: "cross_surface_failure",
    message: options.message,
    stepIds: steps.map((step) => step.stepId),
  });
  for (const step of steps) {
    emit({
      type: "step",
      invocationId: record.recordId,
      stepId: step.stepId,
      actionId: step.actionId,
      title: registry.getAction(step.actionId)?.title ?? step.actionId,
      status: "failed",
      error: options.message,
    });
  }
  emit({
    type: "cross_surface",
    invocationId: record.recordId,
    status: options.canceled ? "canceled" : "failed",
    targetSurfaceId: options.targetSurfaceId,
    timeoutMs: DEFAULT_SURFACE_READINESS_TIMEOUT_MS,
    message: options.message,
    retryable: true,
  });
  emit({ type: "error", invocationId: record.recordId, message: options.message });
}

function markStepsNotExecuted(
  ledger: DbActionLedger,
  recordId: string,
  steps: ActionStepRecord[],
  failure: {
    status: "failed" | "skipped" | "canceled";
    code: string;
    summary: string;
  },
): void {
  for (const step of steps) {
    ledger.updateStep(recordId, step.stepId, {
      status: failure.status,
      undo: { noUndoReason: "step_never_started" },
      executionResult: {
        ok: false,
        errorCode: failure.code,
        errorSummary: failure.summary,
      },
    });
  }
}

function chainResult(
  record: SteeringInvocationRecord,
  status: ChainExecutionResult["status"],
  failure?: ChainExecutionResult["failure"],
): ChainExecutionResult {
  return { recordId: record.recordId, status, record, failure };
}

async function answerFromRoute(
  route: SteeringRoute,
  options: ExecuteRouteOptions,
): Promise<string> {
  if (route.answer) return route.answer;
  const results: Array<{ tool: string; result: unknown }> = [];
  for (const proposal of route.readTools ?? []) {
    const tool = options.registry.getReadTool(proposal.id);
    if (!tool) throw new Error(`Unknown read tool "${proposal.id}".`);
    if (!options.registry.isReadToolAvailableOnSurface(tool.id, options.surfaceId)) {
      throw new Error(`Read tool "${tool.id}" is unavailable on ${options.surfaceId}.`);
    }
    const params = tool.params.parse(proposal.params);
    results.push({
      tool: tool.title,
      result: await tool.query(params, { surfaceId: options.surfaceId }),
    });
  }
  if (!results.length) return "I don’t have a declared read that can answer that yet.";
  // Synthesize a direct answer to the question; fall back to the structured
  // dump if synthesis is unavailable (cap exhausted, provider error). The
  // live surface facts ride along as the authoritative source for totals —
  // read-tool results are bounded pages and must not be counted as if they
  // were the whole population (2026-07-11 browser E2E: "50 opportunities"
  // synthesized from a truncated page while facts said 400).
  const liveFacts: Record<string, unknown> = {};
  for (const facts of options.registry.getLiveFacts(options.surfaceId)) {
    try {
      Object.assign(liveFacts, await facts.publish());
    } catch {
      // Facts unavailable for this request; synthesis proceeds on tool results.
    }
  }
  const synthesized = await synthesizeAnswer(options.message, results, { facts: liveFacts });
  return (
    synthesized ??
    results
      .map((entry) => `${entry.tool}\n${JSON.stringify(entry.result, null, 2)}`)
      .join("\n\n")
  );
}

async function recordReadOnly(
  options: ExecuteRouteOptions,
  kind: "answer" | "clarification" | "refusal",
  text: string,
): Promise<void> {
  const record = options.ledger.createInvocation({
    surfaceRef: options.surfaceId,
    intent: { text: options.message },
    steps: [],
  });
  options.emit({ type: "invocation", invocationId: record.recordId, record });
  options.emit({ type: "message", kind, text });
  options.emit({ type: "done", invocationId: record.recordId, mutated: false, reply: text });
}

async function executeUndoDirective(options: ExecuteRouteOptions): Promise<void> {
  const latest = [...options.ledger.getRecords()]
    .reverse()
    .find((record) =>
      record.steps.some(
        (step) =>
          step.status === "succeeded" &&
          "handleId" in step.undo &&
          step.undo.status === "available",
      ),
    );
  if (!latest) {
    await recordReadOnly(options, "answer", "There is no available action to undo.");
    return;
  }
  const step =
    options.route.directive?.scope === "last_step"
      ? [...latest.steps]
          .reverse()
          .find(
            (candidate) =>
              candidate.status === "succeeded" &&
              "handleId" in candidate.undo &&
              candidate.undo.status === "available",
          )
      : undefined;
  const result = await undoInvocation(
    { invocationId: latest.recordId, stepId: step?.stepId },
    { ledger: options.ledger, registry: options.registry },
  );
  options.emit({
    type: "message",
    kind: "answer",
    text:
      result.status === "succeeded"
        ? "Undone."
        : result.disclosures.join(" ") || `Undo ${result.status}.`,
  });
  options.emit({
    type: "done",
    invocationId: latest.recordId,
    mutated: result.perHandleResults.some((item) => item.status === "succeeded"),
  });
}

async function loadPolicyContext(surfaceId: string, registry: CapabilityRegistry) {
  const [userSetting, grants] = await Promise.all([getSteeringAutonomy(), listActiveGrants()]);
  return { surfaceId, userSetting, grants, availability: registry };
}

function heldEvent(
  request: ApprovalRequest,
  registry: CapabilityRegistry,
): Extract<SteeringStreamEvent, { type: "held" }> {
  const planSteps: PlanStep[] = request.heldSteps.map((step) => ({
    stepId: step.stepId,
    actionId: step.actionId,
    title: step.title,
    description: step.description,
    params: step.params,
  }));
  const uniqueActions = [...new Set(request.heldSteps.map((step) => step.actionId))].map((id) =>
    registry.requireAction(id),
  );
  const grantEligible =
    uniqueActions.length === 1 &&
    uniqueActions.every((action) => {
      try {
        assertGrantableAction(action);
        return true;
      } catch {
        return false;
      }
    });
  const gate: HeldGateCopy = {
    mode: request.mode,
    title:
      planSteps.length === 1 ? planSteps[0].title : `Review ${planSteps.length} planned steps`,
    description:
      planSteps.length === 1
        ? planSteps[0].description
        : "The policy boundary applies to the listed declared actions as one held scope.",
    effects: request.materialEffects,
    undoImplications: request.undoImplications,
  };
  const boundaryMatch = request.gateId.match(/_(\d+)$/);
  const boundary = boundaryMatch ? Number(boundaryMatch[1]) : 0;
  return {
    type: "held",
    invocationId: request.recordId,
    boundary,
    gate,
    planSteps,
    planPreview: request.mode === "Plan preview",
    grantEligible,
  };
}

function watchLedger(
  ledger: ActionLedger,
  registry: CapabilityRegistry,
  emit: EmitSteeringEvent,
  includeRecord: (recordId: string) => boolean,
): () => void {
  const seen = new Map<string, string>();
  const navigationSeen = new Set<string>();
  return ledger.subscribe(() => {
    for (const record of ledger.getRecords()) {
      if (!includeRecord(record.recordId)) continue;
      for (const step of record.steps) {
        const mapped = mapStepStatus(step.status, record.approval.status);
        const key = `${record.recordId}:${step.stepId}`;
        const signature = `${mapped}:${"handleId" in step.undo ? step.undo.status : "none"}:${step.executionResult?.errorSummary ?? ""}`;
        if (seen.get(key) !== signature) {
          seen.set(key, signature);
          emit({
            type: "step",
            invocationId: record.recordId,
            stepId: step.stepId,
            actionId: step.actionId,
            title: registry.getAction(step.actionId)?.title ?? step.actionId,
            status: mapped,
            ...(step.executionResult?.errorSummary
              ? { error: step.executionResult.errorSummary }
              : {}),
          });
          if ("handleId" in step.undo && step.undo.status === "available")
            emit({
              type: "undo_available",
              invocationId: record.recordId,
              stepId: step.stepId,
            });
        }
        const result = step.executionResult?.result as
          | { kind?: string; surface?: string }
          | undefined;
        if (
          step.status === "succeeded" &&
          result?.kind === "navigate" &&
          result.surface &&
          !navigationSeen.has(key)
        ) {
          navigationSeen.add(key);
          const surface = registry.getSurface(result.surface);
          if (surface?.location?.path) {
            const continuation = record.steps.some(
              (candidate) =>
                candidate.order > step.order &&
                (candidate.status === "proposed" || candidate.status === "held"),
            );
            emit({
              type: "navigation",
              invocationId: record.recordId,
              surface: result.surface,
              path: surface.location.path,
              ...(continuation
                ? {
                    continuation: true,
                    timeoutMs: DEFAULT_SURFACE_READINESS_TIMEOUT_MS,
                  }
                : {}),
            });
          }
        }
      }
    }
  });
}

function mapStepStatus(
  status: SteeringInvocationRecord["steps"][number]["status"],
  approval: SteeringInvocationRecord["approval"]["status"],
): SteeringStepStatus {
  if (status === "running") return "executing";
  if (status === "proposed") return "pending";
  if (status === "skipped" && approval === "declined") return "declined";
  if (status === "skipped" || status === "canceled") return "failed";
  return status as SteeringStepStatus;
}

function reuseInvocationLedger(
  ledger: ActionLedger,
  record: SteeringInvocationRecord,
): ActionLedger {
  return new Proxy(ledger, {
    get(target, property, receiver) {
      if (property === "createInvocation") return () => record;
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * Durability barrier (audit finding SA-CONF-079): the sync ActionLedger
 * contract queues Neon writes, so without a barrier a persistence failure
 * would surface only AFTER executors have mutated real state — stranding
 * mutations whose undo handles were never durably recorded. Wrapping every
 * executor with an awaited flush guarantees the invocation-creation and
 * policy-decision writes are durable before the first mutation runs; a flush
 * failure aborts the step before its executor is invoked.
 */
export function withPreExecutionLedgerBarrier(
  registry: CapabilityRegistry,
  ledger: DbActionLedger,
): CapabilityRegistry {
  const wrapAction = (action: ReturnType<CapabilityRegistry["requireAction"]>) => ({
    ...action,
    execute: async (params: unknown, context: unknown) => {
      try {
        await ledger.flush();
      } catch (error) {
        throw new Error(
          `Ledger persistence failed before execution; the action was not run (${
            error instanceof Error ? error.message : String(error)
          }).`,
        );
      }
      return (action.execute as (p: unknown, c: unknown) => Promise<unknown>)(params, context);
    },
  });
  return new Proxy(registry, {
    get(target, property, receiver) {
      if (property === "requireAction") {
        return (id: string) => wrapAction(target.requireAction(id));
      }
      if (property === "getAction") {
        return (id: string) => {
          const action = target.getAction(id);
          return action ? wrapAction(action) : action;
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as CapabilityRegistry;
}

class HeldBoundarySignal extends Error {
  constructor() {
    super("held_boundary_persisted");
    this.name = "HeldBoundarySignal";
  }
}
