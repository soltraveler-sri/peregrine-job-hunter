import type { PolicyDecision } from "@/steerable/vendor/core/policy";
import type {
  ActionLedger,
  ActionStepRecord,
  ApprovalRecord,
  CreateInvocationInput,
  DisclosureRecord,
  LedgerRedactor,
  PolicyDecisionRecord,
  SteeringInvocationRecord,
  UndoAttemptRecord,
  UndoHandleRecord,
} from "@steerable/core";
import {
  DrizzleLedgerPersistence,
  type LedgerPersistence,
  type LedgerRows,
} from "./persistence";

/**
 * Durable implementation of the synchronous vendored ActionLedger seam.
 *
 * The core engine requires immediate read-after-write access, while Neon HTTP
 * can only write asynchronously. This class therefore updates a request-local
 * read model synchronously and queues each single-statement persistence write.
 * Callers must await flush() before ending a request. load() hydrates that read
 * model on later requests, so undo and trace extraction survive cold starts.
 */
export class DbActionLedger implements ActionLedger {
  private readonly records = new Map<string, SteeringInvocationRecord>();
  private readonly listeners = new Set<() => void>();
  private tail: Promise<void> = Promise.resolve();
  private persistenceError: unknown;
  private nextSequence: number;
  private idSequence = 0;

  private constructor(
    private readonly persistence: LedgerPersistence,
    rows: LedgerRows,
    private readonly now: () => Date,
    private readonly redactor?: LedgerRedactor,
  ) {
    for (const record of hydrate(rows)) this.records.set(record.recordId, record);
    this.nextSequence = Math.max(
      Date.now() * 1000,
      ...this.getRecords().map((record) => record.order.sequence),
    );
  }

  static async load(
    options: {
      recordId?: string;
      persistence?: LedgerPersistence;
      now?: () => Date;
      redactor?: LedgerRedactor;
    } = {},
  ): Promise<DbActionLedger> {
    const persistence = options.persistence ?? new DrizzleLedgerPersistence();
    return new DbActionLedger(
      persistence,
      await persistence.load(options.recordId),
      options.now ?? (() => new Date()),
      options.redactor,
    );
  }

  async flush(): Promise<void> {
    await this.tail;
    if (this.persistenceError) throw this.persistenceError;
  }

  createInvocation(input: CreateInvocationInput): SteeringInvocationRecord {
    const recordedAt = this.now().toISOString();
    const recordId = this.id("inv");
    const record: SteeringInvocationRecord = {
      recordId,
      schemaVersion: "steerable-ledger.v0",
      order: { sequence: ++this.nextSequence, recordedAt },
      surfaceRef: input.surfaceRef,
      initiator: input.initiator ?? { kind: "user" },
      intent: this.store(input.intent, "intent"),
      policyDecisions: [],
      approval: { status: "not-required", updatedAt: recordedAt },
      steps: input.steps.map((step, order) => ({
        stepId: step.stepId,
        order,
        actionId: step.actionId,
        params: this.store(step.params, "params", step.actionId, step.sensitive),
        status: "proposed",
        writes: [...step.writes],
        undo: { status: "pending_snapshot_capture" },
      })),
      disclosures: [],
      undoAttempts: [],
    };
    this.records.set(recordId, record);
    const invocationSnapshot = clone(record);
    const stepSnapshots = clone(record.steps);
    this.enqueue(() => this.persistence.insertInvocation(invocationSnapshot));
    this.enqueue(() => this.persistence.insertSteps(recordId, stepSnapshots));
    this.emit();
    return record;
  }

  appendPolicyDecision(recordId: string, decision: PolicyDecision): PolicyDecisionRecord {
    const policy: PolicyDecisionRecord = {
      decisionId: this.id("pol"),
      recordedAt: this.now().toISOString(),
      actionIds: [...decision.actionIds],
      finalMode: decision.finalMode,
      perActionModes: decision.perActionModes.map(({ actionId, mode }) => ({ actionId, mode })),
      chainLevelMode: decision.chainLevelMode,
      executedPrefixEndIndex: decision.executedPrefixEndIndex,
      heldSuffixStartIndex: decision.heldSuffixStartIndex,
      refusalReason: decision.refusalReason,
      requiredGate: decision.requiredGate && {
        ...decision.requiredGate,
        actionIds: [...decision.requiredGate.actionIds],
      },
      rationale: clone(decision.rationale),
    };
    this.requireRecord(recordId).policyDecisions.push(policy);
    this.enqueue(() => this.persistence.appendPolicyDecision(recordId, clone(policy)));
    this.emit();
    return policy;
  }

  setApproval(recordId: string, approval: Omit<ApprovalRecord, "updatedAt">): void {
    const value = { ...clone(approval), updatedAt: this.now().toISOString() };
    this.requireRecord(recordId).approval = value;
    this.enqueue(() => this.persistence.setApproval(recordId, clone(value)));
    this.emit();
  }

  updateStep(
    recordId: string,
    stepId: string,
    patch: Partial<Omit<ActionStepRecord, "stepId" | "order" | "actionId">>,
  ): ActionStepRecord {
    const step = this.step(recordId, stepId);
    const stored = clone(patch);
    Object.assign(step, stored);
    this.enqueue(() => this.persistence.updateStep(recordId, stepId, stored));
    this.emit();
    return step;
  }

  attachUndoHandle(recordId: string, stepId: string, handle: UndoHandleRecord): void {
    this.updateStep(recordId, stepId, { undo: clone(handle) });
  }

  updateUndoHandle(
    recordId: string,
    stepId: string,
    handleId: string,
    patch: Partial<UndoHandleRecord>,
  ): UndoHandleRecord {
    const step = this.step(recordId, stepId);
    if (!("handleId" in step.undo) || step.undo.handleId !== handleId) {
      throw new Error(`Unknown undo handle "${handleId}".`);
    }
    step.undo = { ...step.undo, ...clone(patch) };
    this.enqueue(() =>
      this.persistence.updateStep(recordId, stepId, { undo: clone(step.undo) }),
    );
    this.emit();
    return step.undo;
  }

  appendDisclosure(
    recordId: string,
    disclosure: Omit<DisclosureRecord, "disclosureId">,
  ): DisclosureRecord {
    const entry = { disclosureId: this.id("disc"), ...clone(disclosure) };
    this.requireRecord(recordId).disclosures.push(entry);
    this.enqueue(() => this.persistence.appendDisclosure(recordId, clone(entry)));
    this.emit();
    return entry;
  }

  appendUndoAttempt(
    recordId: string,
    attempt: Omit<UndoAttemptRecord, "undoAttemptId" | "startedAt">,
  ): UndoAttemptRecord {
    const entry = {
      undoAttemptId: this.id("undo"),
      startedAt: this.now().toISOString(),
      ...clone(attempt),
    };
    this.requireRecord(recordId).undoAttempts.push(entry);
    this.enqueue(() => this.persistence.appendUndoAttempt(recordId, clone(entry)));
    this.emit();
    return entry;
  }

  updateUndoAttempt(
    recordId: string,
    undoAttemptId: string,
    patch: Partial<Omit<UndoAttemptRecord, "undoAttemptId" | "startedAt">>,
  ): UndoAttemptRecord {
    const item = this.requireRecord(recordId).undoAttempts.find(
      (attempt) => attempt.undoAttemptId === undoAttemptId,
    );
    if (!item) throw new Error(`Unknown undo attempt "${undoAttemptId}".`);
    Object.assign(item, clone(patch));
    this.enqueue(() => this.persistence.replaceUndoAttempt(recordId, clone(item)));
    this.emit();
    return item;
  }

  getRecord(recordId: string): SteeringInvocationRecord | undefined {
    return this.records.get(recordId);
  }

  requireRecord(recordId: string): SteeringInvocationRecord {
    const record = this.getRecord(recordId);
    if (!record) throw new Error(`Unknown ledger record "${recordId}".`);
    return record;
  }

  getRecords(): SteeringInvocationRecord[] {
    return [...this.records.values()].sort(
      (left, right) => left.order.sequence - right.order.sequence,
    );
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private step(recordId: string, stepId: string): ActionStepRecord {
    const step = this.requireRecord(recordId).steps.find((entry) => entry.stepId === stepId);
    if (!step) throw new Error(`Unknown step "${stepId}".`);
    return step;
  }

  private enqueue(write: () => Promise<void>): void {
    const task = this.tail.then(write);
    this.tail = task.catch((error) => {
      this.persistenceError ??= error;
    });
  }

  private emit(): void {
    this.listeners.forEach((listener) => listener());
  }

  private id(prefix: string): string {
    this.idSequence += 1;
    return `${prefix}_${this.now().getTime().toString(36)}_${this.idSequence.toString(36)}_${globalThis.crypto.randomUUID()}`;
  }

  private store<T>(
    value: T,
    kind: "intent" | "params" | "result" | "error" | "observation",
    actionId?: string,
    redact = false,
  ): T {
    return clone(
      (redact && this.redactor ? this.redactor.redact(value, { kind, actionId }) : value) as T,
    );
  }
}

function hydrate(rows: LedgerRows): SteeringInvocationRecord[] {
  const stepsByRecord = new Map<string, ActionStepRecord[]>();
  for (const row of rows.steps) {
    const steps = stepsByRecord.get(row.invocationId) ?? [];
    const executionResult = row.result as ActionStepRecord["executionResult"] | null;
    steps.push({
      stepId: row.stepId,
      order: row.stepOrder,
      actionId: row.actionId,
      params: row.params,
      status: row.status as ActionStepRecord["status"],
      writes: row.writes as ActionStepRecord["writes"],
      undo: row.undoHandle as ActionStepRecord["undo"],
      executionResult: executionResult ?? undefined,
      repairOfStepId: row.repairOf ?? undefined,
      observations: row.observations ?? undefined,
    });
    stepsByRecord.set(row.invocationId, steps);
  }
  return rows.invocations.map((row) => ({
    recordId: row.recordId,
    schemaVersion: row.schemaVersion as SteeringInvocationRecord["schemaVersion"],
    order: { sequence: row.sequence, recordedAt: row.recordedAt.toISOString() },
    surfaceRef: row.surfaceRef ?? undefined,
    initiator: row.initiator as SteeringInvocationRecord["initiator"],
    intent: row.intent as SteeringInvocationRecord["intent"],
    policyDecisions: row.policyDecisions as PolicyDecisionRecord[],
    approval: {
      status: row.approvalState as ApprovalRecord["status"],
      ...(row.approvalMetadata as Omit<ApprovalRecord, "status">),
    },
    steps: (stepsByRecord.get(row.recordId) ?? []).sort(
      (left, right) => left.order - right.order,
    ),
    disclosures: row.disclosures as DisclosureRecord[],
    undoAttempts: row.undoAttempts as UndoAttemptRecord[],
  }));
}

function clone<T>(value: T): T {
  return value === undefined || value === null
    ? value
    : (JSON.parse(JSON.stringify(value)) as T);
}
