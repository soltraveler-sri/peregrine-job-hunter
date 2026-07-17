import { createServerRegistry } from "@/steerable/registry.server";
import { createTrackerSnapshotAdapter } from "@/steerable/snapshot.server";
import {
  runUndoHandle,
  type ActionExecutionContext,
  type ActionLedger,
  type CapabilityRegistry,
  type StateSnapshot,
  type StateSnapshotAdapter,
  type UndoHandleRecord,
  type UndoHandleStatus,
} from "@steerable/core";
import { DbActionLedger } from "./db-action-ledger";

export interface UndoStepOutcome {
  stepId: string;
  handleId?: string;
  mechanism?: UndoHandleRecord["mechanism"];
  status: UndoHandleStatus;
  errorSummary?: string;
}

export interface UndoInvocationOutcome {
  invocationId: string;
  requestedStepId?: string;
  status: "succeeded" | "partial" | "failed" | "refused";
  perHandleResults: UndoStepOutcome[];
  disclosures: string[];
}

export class UndoInvocationError extends Error {
  constructor(
    message: string,
    readonly code: "not_found" | "invalid_target",
  ) {
    super(message);
    this.name = "UndoInvocationError";
  }
}

export async function undoInvocation(
  input: { invocationId: string; stepId?: string },
  options: {
    ledger?: DbActionLedger;
    registry?: CapabilityRegistry;
    snapshotStore?: StateSnapshotAdapter;
    now?: () => Date;
  } = {},
): Promise<UndoInvocationOutcome> {
  const now = options.now ?? (() => new Date());
  const ledger =
    options.ledger ?? (await DbActionLedger.load({ recordId: input.invocationId, now }));
  const record = ledger.getRecord(input.invocationId);
  if (!record)
    throw new UndoInvocationError(
      `Unknown ledger record "${input.invocationId}".`,
      "not_found",
    );

  const registry = options.registry ?? createServerRegistry();
  const snapshotStore = options.snapshotStore ?? lazyTrackerSnapshotAdapter();
  const context: ActionExecutionContext = {
    registry,
    surfaceId: record.surfaceRef ?? "intercepts",
    snapshotStore,
    now,
  };
  const candidates = input.stepId
    ? record.steps.filter((step) => step.stepId === input.stepId)
    : record.steps
        .filter((step) => step.status === "succeeded")
        .sort((left, right) => right.order - left.order);
  if (input.stepId && candidates.length === 0) {
    throw new UndoInvocationError(
      `Unknown step "${input.stepId}" for invocation "${input.invocationId}".`,
      "invalid_target",
    );
  }

  const handleIds = candidates.flatMap((step) =>
    "handleId" in step.undo ? [step.undo.handleId] : [],
  );
  const attempt = ledger.appendUndoAttempt(input.invocationId, {
    targetHandleIds: handleIds,
    status: "pending",
    perHandleResults: [],
  });
  const perHandleResults: UndoStepOutcome[] = [];

  for (const step of candidates) {
    if (!("handleId" in step.undo)) {
      perHandleResults.push({
        stepId: step.stepId,
        status: "unavailable",
        errorSummary:
          "noUndoReason" in step.undo ? step.undo.noUndoReason : "undo_handle_not_captured",
      });
      continue;
    }

    const storedHandle = step.undo;
    const expiresAt = storedHandle.expiresAt ? Date.parse(storedHandle.expiresAt) : undefined;
    if (
      storedHandle.status === "available" &&
      expiresAt !== undefined &&
      (!Number.isFinite(expiresAt) || expiresAt <= now().getTime())
    ) {
      ledger.updateUndoHandle(record.recordId, step.stepId, storedHandle.handleId, {
        status: "expired",
        invalidationReason: "undo_window_expired",
      });
    }
    const current = step.undo as UndoHandleRecord;
    if (current.status !== "available") {
      perHandleResults.push({
        stepId: step.stepId,
        handleId: current.handleId,
        mechanism: current.mechanism,
        status: current.status,
        errorSummary: current.invalidationReason ?? `Undo handle is ${current.status}.`,
      });
      continue;
    }

    let executable: UndoHandleRecord & {
      execute(context: ActionExecutionContext): Promise<unknown>;
    };
    try {
      executable = makeExecutableHandle(current, registry, context);
    } catch (error) {
      const errorSummary = errorMessage(error);
      ledger.updateUndoHandle(record.recordId, step.stepId, current.handleId, {
        status: "unavailable",
        invalidationReason: errorSummary,
      });
      perHandleResults.push({
        stepId: step.stepId,
        handleId: current.handleId,
        mechanism: current.mechanism,
        status: "unavailable",
        errorSummary,
      });
      continue;
    }

    // The vendored runner updates undo status and step status. Its in-memory
    // implementation also writes a synthetic "undone" execution result; the
    // durable ledger must retain the original execution fact, so suppress that
    // one field while delegating the rest of the machinery unchanged.
    const result = await runUndoHandle(
      withHistoricalExecutionResult(ledger),
      executable,
      context,
    );
    let status = result.status;
    let errorSummary = result.errorSummary;
    if (result.status === "failed" && isMissingTarget(result.errorSummary)) {
      status = "superseded";
      errorSummary = result.errorSummary ?? "Undo target no longer exists.";
      ledger.updateUndoHandle(record.recordId, step.stepId, current.handleId, {
        status,
        invalidationReason: errorSummary,
      });
    }
    perHandleResults.push({
      stepId: step.stepId,
      handleId: current.handleId,
      mechanism: current.mechanism,
      status,
      errorSummary,
    });
  }

  const succeeded = perHandleResults.filter((result) => result.status === "succeeded").length;
  const status: UndoInvocationOutcome["status"] =
    succeeded === perHandleResults.length && succeeded > 0
      ? "succeeded"
      : succeeded > 0
        ? "partial"
        : perHandleResults.every(
              (result) =>
                result.status === "unavailable" ||
                result.status === "expired" ||
                result.status === "superseded",
            )
          ? "refused"
          : "failed";
  const disclosures = status === "succeeded" ? [] : [formatDisclosure(perHandleResults)];
  ledger.updateUndoAttempt(input.invocationId, attempt.undoAttemptId, {
    status,
    settledAt: now().toISOString(),
    perHandleResults: perHandleResults.flatMap((result) =>
      result.handleId
        ? [
            {
              handleId: result.handleId,
              status: result.status,
              errorSummary: result.errorSummary,
            },
          ]
        : [],
    ),
    disclosure: disclosures[0],
  });
  if (disclosures[0]) {
    ledger.appendDisclosure(input.invocationId, {
      kind: "partial_undo",
      message: disclosures[0],
      stepIds: perHandleResults
        .filter((result) => result.status !== "succeeded")
        .map((result) => result.stepId),
    });
  }
  await ledger.flush();
  return {
    invocationId: input.invocationId,
    requestedStepId: input.stepId,
    status,
    perHandleResults,
    disclosures,
  };
}

function makeExecutableHandle(
  handle: UndoHandleRecord,
  registry: CapabilityRegistry,
  context: ActionExecutionContext,
): UndoHandleRecord & { execute(context: ActionExecutionContext): Promise<unknown> } {
  const action = registry.requireAction(handle.actionId);
  if (handle.mechanism === "runtime_snapshot") {
    const snapshot = (handle.payload as { snapshot?: StateSnapshot } | undefined)?.snapshot;
    if (!snapshot) throw new Error("Snapshot undo handle has no captured snapshot.");
    return {
      ...handle,
      execute: async () => {
        if (!context.snapshotStore)
          throw new Error("Snapshot undo requires a StateSnapshotAdapter.");
        await context.snapshotStore.restore(snapshot);
      },
    };
  }
  if (handle.mechanism === "honest_irreversible") {
    throw new Error("Action is honestly irreversible.");
  }
  if (!action.undo)
    throw new Error(`Action "${handle.actionId}" no longer declares an undo binding.`);
  const payload = handle.payload as
    | { params?: unknown; result?: unknown; snapshot?: StateSnapshot }
    | undefined;
  if (!payload || !("params" in payload))
    throw new Error("Declared inverse handle has no persisted parameters.");
  return {
    ...handle,
    execute: async (runtimeContext) =>
      action.undo?.(
        {
          params: payload.params,
          result: payload.result,
          snapshot: payload.snapshot,
        },
        runtimeContext,
      ),
  };
}

function withHistoricalExecutionResult(ledger: ActionLedger): ActionLedger {
  return new Proxy(ledger, {
    get(target, property, receiver) {
      if (property === "updateStep") {
        return (recordId: string, stepId: string, patch: Record<string, unknown>) => {
          if (
            patch.status === "undone" &&
            (patch.executionResult as { result?: unknown } | undefined)?.result === "undone"
          ) {
            const historicalPatch = { ...patch };
            delete historicalPatch.executionResult;
            return target.updateStep(recordId, stepId, historicalPatch);
          }
          return target.updateStep(recordId, stepId, patch);
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function formatDisclosure(results: UndoStepOutcome[]): string {
  const reversed = results
    .filter((result) => result.status === "succeeded")
    .map((result) => result.stepId);
  const notReversed = results
    .filter((result) => result.status !== "succeeded")
    .map((result) => `${result.stepId} (${result.status})`);
  return `Partial undo: reversed ${reversed.join(", ") || "none"}; not reversed ${notReversed.join(", ") || "none"}.`;
}

function isMissingTarget(message?: string): boolean {
  return Boolean(
    message && /not found|no longer exists|missing target|already deleted/i.test(message),
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function lazyTrackerSnapshotAdapter(): StateSnapshotAdapter {
  let adapter: StateSnapshotAdapter | undefined;
  const get = () => (adapter ??= createTrackerSnapshotAdapter());
  return {
    capture: (keys) => get().capture(keys),
    restore: (snapshot) => get().restore(snapshot),
  };
}
