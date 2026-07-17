import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { getDb, type Db } from "@/db/client";
import {
  steeringInvocations,
  steeringSteps,
  type SteeringInvocationRow,
  type SteeringStepRow,
} from "@/db/schema";
import type {
  ActionStepRecord,
  ApprovalRecord,
  DisclosureRecord,
  PolicyDecisionRecord,
  SteeringInvocationRecord,
  UndoAttemptRecord,
} from "@steerable/core";

export interface LedgerRows {
  invocations: SteeringInvocationRow[];
  steps: SteeringStepRow[];
}

/** Async persistence seam kept separate so contract tests never need a real DB. */
export interface LedgerPersistence {
  load(recordId?: string): Promise<LedgerRows>;
  insertInvocation(record: SteeringInvocationRecord): Promise<void>;
  insertSteps(recordId: string, steps: ActionStepRecord[]): Promise<void>;
  appendPolicyDecision(recordId: string, decision: PolicyDecisionRecord): Promise<void>;
  setApproval(recordId: string, approval: ApprovalRecord): Promise<void>;
  updateStep(recordId: string, stepId: string, patch: Partial<ActionStepRecord>): Promise<void>;
  appendDisclosure(recordId: string, disclosure: DisclosureRecord): Promise<void>;
  appendUndoAttempt(recordId: string, attempt: UndoAttemptRecord): Promise<void>;
  replaceUndoAttempt(recordId: string, attempt: UndoAttemptRecord): Promise<void>;
}

/** Neon HTTP implementation: every write is one statement and no transaction is used. */
export class DrizzleLedgerPersistence implements LedgerPersistence {
  constructor(private readonly db: Db = getDb()) {}

  async load(recordId?: string): Promise<LedgerRows> {
    const invocations = recordId
      ? await this.db
          .select()
          .from(steeringInvocations)
          .where(eq(steeringInvocations.recordId, recordId))
      : await this.db
          .select()
          .from(steeringInvocations)
          .orderBy(asc(steeringInvocations.sequence));
    if (invocations.length === 0) return { invocations, steps: [] };
    const ids = invocations.map((row) => row.recordId);
    const steps = await this.db
      .select()
      .from(steeringSteps)
      .where(inArray(steeringSteps.invocationId, ids))
      .orderBy(asc(steeringSteps.stepOrder));
    return { invocations, steps };
  }

  async insertInvocation(record: SteeringInvocationRecord): Promise<void> {
    await this.db
      .insert(steeringInvocations)
      .values({
        recordId: record.recordId,
        sequence: record.order.sequence,
        recordedAt: new Date(record.order.recordedAt),
        surfaceRef: record.surfaceRef,
        initiator: record.initiator,
        intent: record.intent,
        approvalState: record.approval.status,
        approvalMetadata: approvalMetadata(record.approval),
        policyDecisions: record.policyDecisions,
        disclosures: record.disclosures,
        undoAttempts: record.undoAttempts,
        schemaVersion: record.schemaVersion,
      })
      .onConflictDoNothing();
  }

  async insertSteps(recordId: string, steps: ActionStepRecord[]): Promise<void> {
    if (steps.length === 0) return;
    await this.db
      .insert(steeringSteps)
      .values(steps.map((step) => stepValues(recordId, step)))
      .onConflictDoNothing();
  }

  async appendPolicyDecision(recordId: string, decision: PolicyDecisionRecord): Promise<void> {
    await this.db
      .update(steeringInvocations)
      .set({
        policyDecisions: sql`${steeringInvocations.policyDecisions} || ${jsonb([decision])}`,
      })
      .where(eq(steeringInvocations.recordId, recordId));
  }

  async setApproval(recordId: string, approval: ApprovalRecord): Promise<void> {
    await this.db
      .update(steeringInvocations)
      .set({
        approvalState: approval.status,
        approvalMetadata: approvalMetadata(approval),
      })
      .where(eq(steeringInvocations.recordId, recordId));
  }

  async updateStep(
    recordId: string,
    stepId: string,
    patch: Partial<ActionStepRecord>,
  ): Promise<void> {
    const values: Partial<typeof steeringSteps.$inferInsert> = {};
    if (patch.status !== undefined) values.status = patch.status;
    if (patch.params !== undefined) values.params = patch.params;
    if (patch.writes !== undefined) values.writes = patch.writes;
    if (patch.undo !== undefined) values.undoHandle = patch.undo;
    if (patch.executionResult !== undefined) {
      values.result = patch.executionResult;
      values.error = patch.executionResult.errorSummary ?? null;
    }
    if (patch.observations !== undefined) values.observations = patch.observations;
    if (patch.repairOfStepId !== undefined) values.repairOf = patch.repairOfStepId;
    if (Object.keys(values).length === 0) return;
    await this.db
      .update(steeringSteps)
      .set(values)
      .where(and(eq(steeringSteps.invocationId, recordId), eq(steeringSteps.stepId, stepId)));
  }

  async appendDisclosure(recordId: string, disclosure: DisclosureRecord): Promise<void> {
    await this.db
      .update(steeringInvocations)
      .set({
        disclosures: sql`${steeringInvocations.disclosures} || ${jsonb([disclosure])}`,
      })
      .where(eq(steeringInvocations.recordId, recordId));
  }

  async appendUndoAttempt(recordId: string, attempt: UndoAttemptRecord): Promise<void> {
    await this.db
      .update(steeringInvocations)
      .set({
        undoAttempts: sql`${steeringInvocations.undoAttempts} || ${jsonb([attempt])}`,
      })
      .where(eq(steeringInvocations.recordId, recordId));
  }

  async replaceUndoAttempt(recordId: string, attempt: UndoAttemptRecord): Promise<void> {
    await this.db
      .update(steeringInvocations)
      .set({
        undoAttempts: sql`(
        SELECT COALESCE(jsonb_agg(
          CASE WHEN item.value->>'undoAttemptId' = ${attempt.undoAttemptId}
            THEN ${jsonb(attempt)} ELSE item.value END
          ORDER BY item.ordinality
        ), '[]'::jsonb)
        FROM jsonb_array_elements(${steeringInvocations.undoAttempts}) WITH ORDINALITY AS item(value, ordinality)
      )`,
      })
      .where(eq(steeringInvocations.recordId, recordId));
  }
}

function stepValues(
  recordId: string,
  step: ActionStepRecord,
): typeof steeringSteps.$inferInsert {
  return {
    stepId: step.stepId,
    invocationId: recordId,
    stepOrder: step.order,
    actionId: step.actionId,
    params: step.params,
    status: step.status,
    writes: step.writes,
    undoHandle: step.undo,
    result: step.executionResult,
    error: step.executionResult?.errorSummary,
    observations: step.observations,
    repairOf: step.repairOfStepId,
  };
}

function approvalMetadata(approval: ApprovalRecord): Omit<ApprovalRecord, "status"> {
  const metadata = { ...approval } as Partial<ApprovalRecord>;
  delete metadata.status;
  return metadata as Omit<ApprovalRecord, "status">;
}

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value)}::jsonb`;
}
