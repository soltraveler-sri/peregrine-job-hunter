import { describe, expect, it } from "vitest";
import {
  CapabilityRegistry,
  createMemorySnapshotStore,
  createStrictObjectSchema,
  defineAction,
  extractLedgerTrace,
  resolveActionPolicy,
  type ActionDeclaration,
  type ActionStepRecord,
  type ApprovalRecord,
  type DisclosureRecord,
  type PolicyDecisionRecord,
  type SteeringInvocationRecord,
  type UndoAttemptRecord,
  type UndoHandleRecord,
} from "@steerable/core";
import type { SteeringInvocationRow, SteeringStepRow } from "@/db/schema";
import { DbActionLedger } from "./db-action-ledger";
import type { LedgerPersistence, LedgerRows } from "./persistence";
import { undoInvocation } from "./undo-service";

const valueSchema = createStrictObjectSchema<{ value: string }>(["value"], (input) => {
  if (typeof input.value !== "string") throw new Error("value must be a string");
  return { value: input.value };
});

function declaration(
  id: string,
  overrides: Partial<ActionDeclaration<{ value: string }, string>> = {},
): ActionDeclaration<{ value: string }, string> {
  return defineAction({
    id,
    title: id,
    description: id,
    params: valueSchema,
    reads: ["test.value"],
    writes: ["test.value"],
    risk: "mutating",
    reversibility: { kind: "undoable" },
    effects: { external: false, cost: "none", sensitive: false },
    confirmation: "never",
    preconditions: [],
    execute: ({ value }) => value,
    undo: () => undefined,
    guidance: "test",
    examples: [{ user: "test", params: { value: "x" } }],
    ...overrides,
  });
}

function handle(
  recordId: string,
  stepId: string,
  actionId: string,
  payload: unknown,
  mechanism: UndoHandleRecord["mechanism"] = "declared_inverse",
): UndoHandleRecord {
  return {
    handleId: `handle_${stepId}`,
    recordId,
    stepId,
    actionId,
    reversibilityKind: mechanism === "runtime_snapshot" ? "snapshot" : "undoable",
    mechanism,
    status: "available",
    eligibilityScope: "step",
    restoration: "full",
    stateKeys: ["test.value"],
    payload,
  };
}

async function fresh(now = new Date("2026-07-10T12:00:00.000Z")) {
  const persistence = new FakeLedgerPersistence();
  const ledger = await DbActionLedger.load({ persistence, now: () => now });
  return { ledger, persistence };
}

function createRecord(ledger: DbActionLedger, actionIds: string[]) {
  return ledger.createInvocation({
    surfaceRef: "intercepts",
    intent: { text: "do it" },
    initiator: { kind: "user", ref: "operator" },
    steps: actionIds.map((actionId, index) => ({
      stepId: `step_${index + 1}`,
      actionId,
      params: { value: `after_${index + 1}` },
      writes: ["test.value"],
    })),
  });
}

describe("DbActionLedger contract", () => {
  it("persists and rehydrates the minimal invocation and step record fields", async () => {
    const { ledger, persistence } = await fresh();
    const record = createRecord(ledger, ["test.set_value"]);
    await ledger.flush();
    const rehydrated = await DbActionLedger.load({ persistence });
    const stored = rehydrated.requireRecord(record.recordId);

    expect(stored).toMatchObject({
      recordId: record.recordId,
      schemaVersion: "steerable-ledger.v0",
      order: { sequence: expect.any(Number), recordedAt: expect.any(String) },
      surfaceRef: "intercepts",
      initiator: { kind: "user", ref: "operator" },
      intent: { text: "do it" },
      approval: { status: "not-required", updatedAt: expect.any(String) },
      policyDecisions: [],
      disclosures: [],
      undoAttempts: [],
    });
    expect(stored.steps[0]).toMatchObject({
      stepId: "step_1",
      order: 0,
      actionId: "test.set_value",
      params: { value: "after_1" },
      status: "proposed",
      writes: ["test.value"],
      undo: { status: "pending_snapshot_capture" },
    });
  });

  it("keeps policy facts separate from approval, executor, and undo failures", async () => {
    const { ledger } = await fresh();
    const action = declaration("test.set_value", {
      undo: () => {
        throw new Error("inverse exploded");
      },
    });
    const registry = new CapabilityRegistry({ actions: [action] });
    const record = createRecord(ledger, [action.id]);
    const policy = ledger.appendPolicyDecision(
      record.recordId,
      resolveActionPolicy(registry.requireAction(action.id), {
        posture: "creative-tool",
        currentSurface: "intercepts",
      }),
    );
    const policyBefore = structuredClone(policy);
    ledger.setApproval(record.recordId, { status: "declined", reason: "operator declined" });
    ledger.updateStep(record.recordId, "step_1", {
      status: "succeeded",
      executionResult: {
        ok: false,
        errorCode: "executor_failed",
        errorSummary: "executor exploded",
      },
    });
    ledger.attachUndoHandle(
      record.recordId,
      "step_1",
      handle(record.recordId, "step_1", action.id, {
        params: { value: "after" },
        result: "before",
      }),
    );
    const outcome = await undoInvocation(
      { invocationId: record.recordId, stepId: "step_1" },
      { ledger, registry },
    );

    expect(outcome.status).toBe("failed");
    expect(ledger.requireRecord(record.recordId).policyDecisions).toEqual([policyBefore]);
    expect(ledger.requireRecord(record.recordId).approval.status).toBe("declined");
    expect(ledger.requireRecord(record.recordId).steps[0].executionResult?.errorCode).toBe(
      "executor_failed",
    );
  });

  it("projects the canonical ledger trace shape from rehydrated records", async () => {
    const { ledger, persistence } = await fresh();
    const action = declaration("test.set_value");
    const registry = new CapabilityRegistry({ actions: [action] });
    const record = createRecord(ledger, [action.id]);
    ledger.appendPolicyDecision(
      record.recordId,
      resolveActionPolicy(registry.requireAction(action.id), {
        posture: "creative-tool",
        currentSurface: "intercepts",
      }),
    );
    ledger.updateStep(record.recordId, "step_1", {
      status: "failed",
      executionResult: { ok: false, errorCode: "boom" },
    });
    await ledger.flush();
    const rehydrated = await DbActionLedger.load({ persistence });

    expect(extractLedgerTrace(rehydrated.getRecords())).toEqual([
      expect.objectContaining({
        recordId: record.recordId,
        surfaceRef: "intercepts",
        approvalStatus: "not-required",
        policy: [
          expect.objectContaining({ actionIds: [action.id], reasonCodes: expect.any(Array) }),
        ],
        steps: [
          expect.objectContaining({
            stepId: "step_1",
            actionId: action.id,
            status: "failed",
            undoStatus: "pending_snapshot_capture",
            errorCode: "boom",
          }),
        ],
        disclosures: [],
      }),
    ]);
  });
});

describe("durable undo service", () => {
  it("round-trips declared inverse and runtime snapshot handles", async () => {
    const { ledger } = await fresh();
    let inverseState = "after";
    const inverse = declaration("palette.set_inverse", {
      undo: ({ result }) => {
        inverseState = result ?? "missing";
        return inverseState;
      },
    });
    const snapshotState = createMemorySnapshotStore({ "test.value": "after" });
    const snapshot = declaration("palette.set_snapshot", {
      reversibility: { kind: "snapshot" },
      undo: undefined,
    });
    const registry = new CapabilityRegistry({ actions: [inverse, snapshot] });
    const record = createRecord(ledger, [inverse.id, snapshot.id]);
    ledger.updateStep(record.recordId, "step_1", {
      status: "succeeded",
      executionResult: { ok: true, result: "before" },
    });
    ledger.attachUndoHandle(
      record.recordId,
      "step_1",
      handle(record.recordId, "step_1", inverse.id, {
        params: { value: "after" },
        result: "before",
      }),
    );
    ledger.updateStep(record.recordId, "step_2", {
      status: "succeeded",
      executionResult: { ok: true, result: "after" },
    });
    ledger.attachUndoHandle(
      record.recordId,
      "step_2",
      handle(
        record.recordId,
        "step_2",
        snapshot.id,
        {
          snapshot: {
            capturedAt: "2026-07-10T11:59:00.000Z",
            keys: ["test.value"],
            values: { "test.value": "before" },
          },
        },
        "runtime_snapshot",
      ),
    );

    expect(
      (
        await undoInvocation(
          { invocationId: record.recordId, stepId: "step_1" },
          { ledger, registry },
        )
      ).status,
    ).toBe("succeeded");
    expect(inverseState).toBe("before");
    expect(
      (
        await undoInvocation(
          { invocationId: record.recordId, stepId: "step_2" },
          {
            ledger,
            registry,
            snapshotStore: snapshotState.adapter,
          },
        )
      ).status,
    ).toBe("succeeded");
    expect(snapshotState.read("test.value")).toBe("before");
  });

  it("honestly refuses an irreversible step and records its disclosure", async () => {
    const { ledger } = await fresh();
    const irreversible = declaration("project.send_file", {
      reversibility: { kind: "irreversible" },
      undo: undefined,
    });
    const registry = new CapabilityRegistry({ actions: [irreversible] });
    const record = createRecord(ledger, [irreversible.id]);
    ledger.updateStep(record.recordId, "step_1", {
      status: "succeeded",
      undo: { noUndoReason: "honest_irreversible" },
      executionResult: { ok: true, result: "sent" },
    });

    const outcome = await undoInvocation(
      { invocationId: record.recordId, stepId: "step_1" },
      { ledger, registry },
    );
    expect(outcome).toMatchObject({
      status: "refused",
      perHandleResults: [
        { stepId: "step_1", status: "unavailable", errorSummary: "honest_irreversible" },
      ],
    });
    expect(ledger.requireRecord(record.recordId).disclosures.at(-1)?.kind).toBe("partial_undo");
  });

  it("undoes a mixed chain in reverse order and discloses every unavailable step", async () => {
    const { ledger } = await fresh();
    const order: string[] = [];
    const first = declaration("palette.set_first", {
      undo: () => {
        order.push("first");
      },
    });
    const irreversible = declaration("project.send_file", {
      reversibility: { kind: "irreversible" },
      undo: undefined,
    });
    const last = declaration("palette.set_last", {
      undo: () => {
        order.push("last");
      },
    });
    const registry = new CapabilityRegistry({ actions: [first, irreversible, last] });
    const record = createRecord(ledger, [first.id, irreversible.id, last.id]);
    for (const step of record.steps)
      ledger.updateStep(record.recordId, step.stepId, {
        status: "succeeded",
        executionResult: { ok: true, result: step.actionId },
      });
    ledger.attachUndoHandle(
      record.recordId,
      "step_1",
      handle(record.recordId, "step_1", first.id, { params: { value: "x" }, result: "x" }),
    );
    ledger.updateStep(record.recordId, "step_2", {
      undo: { noUndoReason: "honest_irreversible" },
    });
    ledger.attachUndoHandle(
      record.recordId,
      "step_3",
      handle(record.recordId, "step_3", last.id, { params: { value: "x" }, result: "x" }),
    );

    const outcome = await undoInvocation(
      { invocationId: record.recordId },
      { ledger, registry },
    );
    expect(order).toEqual(["last", "first"]);
    expect(outcome.status).toBe("partial");
    expect(outcome.perHandleResults.map((result) => result.stepId)).toEqual([
      "step_3",
      "step_2",
      "step_1",
    ]);
    expect(outcome.disclosures[0]).toContain("step_2 (unavailable)");
  });

  it("records and discloses a superseded handle when its row was already deleted", async () => {
    const { ledger } = await fresh();
    const action = declaration("palette.remove_entry", {
      undo: () => {
        throw new Error("undo target was not found");
      },
    });
    const registry = new CapabilityRegistry({ actions: [action] });
    const record = createRecord(ledger, [action.id]);
    ledger.updateStep(record.recordId, "step_1", {
      status: "succeeded",
      executionResult: { ok: true, result: { id: "gone" } },
    });
    ledger.attachUndoHandle(
      record.recordId,
      "step_1",
      handle(record.recordId, "step_1", action.id, {
        params: { value: "gone" },
        result: { id: "gone" },
      }),
    );

    const outcome = await undoInvocation(
      { invocationId: record.recordId },
      { ledger, registry },
    );
    expect(outcome.status).toBe("refused");
    expect(outcome.perHandleResults[0]).toMatchObject({
      status: "superseded",
      errorSummary: "undo target was not found",
    });
    expect(
      (ledger.requireRecord(record.recordId).steps[0].undo as UndoHandleRecord).status,
    ).toBe("superseded");
    expect(outcome.disclosures[0]).toContain("step_1 (superseded)");
  });

  it("revalidates expiry instead of exposing stale undo availability", async () => {
    const { ledger } = await fresh();
    let undoCalls = 0;
    const action = declaration("palette.restore_entry", {
      undo: () => {
        undoCalls += 1;
      },
    });
    const registry = new CapabilityRegistry({ actions: [action] });
    const record = createRecord(ledger, [action.id]);
    ledger.updateStep(record.recordId, "step_1", {
      status: "succeeded",
      executionResult: { ok: true, result: { id: "old" } },
    });
    ledger.attachUndoHandle(record.recordId, "step_1", {
      ...handle(record.recordId, "step_1", action.id, {
        params: { value: "old" },
        result: { id: "old" },
      }),
      expiresAt: "2026-07-10T11:59:59.000Z",
    });

    const outcome = await undoInvocation(
      { invocationId: record.recordId },
      { ledger, registry, now: () => new Date("2026-07-10T12:00:00.000Z") },
    );
    expect(undoCalls).toBe(0);
    expect(outcome.perHandleResults[0]).toMatchObject({
      status: "expired",
      errorSummary: "undo_window_expired",
    });
    expect(outcome.disclosures[0]).toContain("step_1 (expired)");
  });
});

class FakeLedgerPersistence implements LedgerPersistence {
  private readonly invocations = new Map<string, SteeringInvocationRow>();
  private readonly steps = new Map<string, SteeringStepRow>();

  async load(recordId?: string): Promise<LedgerRows> {
    const invocations = [...this.invocations.values()]
      .filter((row) => !recordId || row.recordId === recordId)
      .map(cloneInvocationRow);
    const ids = new Set(invocations.map((row) => row.recordId));
    return {
      invocations,
      steps: [...this.steps.values()]
        .filter((row) => ids.has(row.invocationId))
        .map(cloneStepRow),
    };
  }

  async insertInvocation(record: SteeringInvocationRecord): Promise<void> {
    this.invocations.set(record.recordId, {
      recordId: record.recordId,
      sequence: record.order.sequence,
      recordedAt: new Date(record.order.recordedAt),
      surfaceRef: record.surfaceRef ?? null,
      initiator: structuredClone(record.initiator),
      intent: structuredClone(record.intent),
      approvalState: record.approval.status,
      approvalMetadata: withoutStatus(record.approval),
      policyDecisions: structuredClone(record.policyDecisions),
      disclosures: structuredClone(record.disclosures),
      undoAttempts: structuredClone(record.undoAttempts),
      schemaVersion: record.schemaVersion,
    });
  }

  async insertSteps(recordId: string, steps: ActionStepRecord[]): Promise<void> {
    for (const step of steps) this.steps.set(step.stepId, toStepRow(recordId, step));
  }

  async appendPolicyDecision(recordId: string, decision: PolicyDecisionRecord): Promise<void> {
    const row = this.invocations.get(recordId)!;
    row.policyDecisions = [
      ...(row.policyDecisions as PolicyDecisionRecord[]),
      structuredClone(decision),
    ];
  }

  async setApproval(recordId: string, approval: ApprovalRecord): Promise<void> {
    const row = this.invocations.get(recordId)!;
    row.approvalState = approval.status;
    row.approvalMetadata = withoutStatus(approval);
  }

  async updateStep(
    _recordId: string,
    stepId: string,
    patch: Partial<ActionStepRecord>,
  ): Promise<void> {
    const row = this.steps.get(stepId)!;
    if (patch.status !== undefined) row.status = patch.status;
    if (patch.params !== undefined) row.params = structuredClone(patch.params);
    if (patch.writes !== undefined) row.writes = structuredClone(patch.writes);
    if (patch.undo !== undefined) row.undoHandle = structuredClone(patch.undo);
    if (patch.executionResult !== undefined) {
      row.result = structuredClone(patch.executionResult);
      row.error = patch.executionResult.errorSummary ?? null;
    }
    if (patch.observations !== undefined)
      row.observations = structuredClone(patch.observations);
    if (patch.repairOfStepId !== undefined) row.repairOf = patch.repairOfStepId;
  }

  async appendDisclosure(recordId: string, disclosure: DisclosureRecord): Promise<void> {
    const row = this.invocations.get(recordId)!;
    row.disclosures = [...(row.disclosures as DisclosureRecord[]), structuredClone(disclosure)];
  }

  async appendUndoAttempt(recordId: string, attempt: UndoAttemptRecord): Promise<void> {
    const row = this.invocations.get(recordId)!;
    row.undoAttempts = [...(row.undoAttempts as UndoAttemptRecord[]), structuredClone(attempt)];
  }

  async replaceUndoAttempt(recordId: string, attempt: UndoAttemptRecord): Promise<void> {
    const row = this.invocations.get(recordId)!;
    row.undoAttempts = (row.undoAttempts as UndoAttemptRecord[]).map((item) =>
      item.undoAttemptId === attempt.undoAttemptId ? structuredClone(attempt) : item,
    );
  }
}

function toStepRow(recordId: string, step: ActionStepRecord): SteeringStepRow {
  return {
    stepId: step.stepId,
    invocationId: recordId,
    stepOrder: step.order,
    actionId: step.actionId,
    params: structuredClone(step.params),
    status: step.status,
    writes: structuredClone(step.writes),
    undoHandle: structuredClone(step.undo),
    result: structuredClone(step.executionResult ?? null),
    error: step.executionResult?.errorSummary ?? null,
    observations: structuredClone(step.observations ?? null),
    repairOf: step.repairOfStepId ?? null,
  };
}

function withoutStatus(approval: ApprovalRecord): Omit<ApprovalRecord, "status"> {
  const metadata = { ...approval } as Partial<ApprovalRecord>;
  delete metadata.status;
  return structuredClone(metadata) as Omit<ApprovalRecord, "status">;
}

function cloneInvocationRow(row: SteeringInvocationRow): SteeringInvocationRow {
  return { ...structuredClone(row), recordedAt: new Date(row.recordedAt) };
}

function cloneStepRow(row: SteeringStepRow): SteeringStepRow {
  return structuredClone(row);
}
