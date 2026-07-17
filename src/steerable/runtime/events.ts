import type { ApprovalRequest, SteeringInvocationRecord } from "@steerable/core";
import type { SteeringRouteClass } from "@/steerable/router";

export type SteeringStepStatus =
  | "pending"
  | "executing"
  | "succeeded"
  | "held"
  | "failed"
  | "declined"
  | "undone";

export interface HeldGateCopy {
  mode: ApprovalRequest["mode"];
  title: string;
  description: string;
  effects: ApprovalRequest["materialEffects"];
  undoImplications: string;
}

export interface PlanStep {
  stepId: string;
  actionId: string;
  title: string;
  description: string;
  params: unknown;
}

export type CrossSurfaceStatus = "waiting" | "continuing" | "failed" | "canceled";

export type SteeringStreamEvent =
  | { type: "route"; routeClass: SteeringRouteClass; source: "deterministic" | "model" }
  | { type: "message"; kind: "answer" | "clarification" | "refusal" | "note"; text: string }
  | { type: "invocation"; invocationId: string; record: SteeringInvocationRecord }
  | {
      type: "step";
      invocationId: string;
      stepId: string;
      actionId: string;
      title: string;
      status: SteeringStepStatus;
      error?: string;
    }
  | { type: "undo_available"; invocationId: string; stepId: string }
  | {
      type: "held";
      invocationId: string;
      boundary: number;
      gate: HeldGateCopy;
      planSteps: PlanStep[];
      planPreview: boolean;
      grantEligible: boolean;
    }
  | {
      type: "navigation";
      invocationId: string;
      surface: string;
      path: string;
      continuation?: boolean;
      timeoutMs?: number;
    }
  | {
      type: "cross_surface";
      invocationId: string;
      status: CrossSurfaceStatus;
      targetSurfaceId: string;
      timeoutMs: number;
      message: string;
      retryable?: boolean;
    }
  | {
      type: "tokens";
      turn: number;
      turnIn: number;
      turnOut: number;
      totalIn: number;
      totalOut: number;
    }
  | { type: "done"; invocationId?: string; mutated: boolean; reply?: string }
  | { type: "error"; message: string; invocationId?: string; recoverable?: boolean };

export const NDJSON_HEADERS = {
  "Content-Type": "application/x-ndjson; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  "X-Accel-Buffering": "no",
  "X-Content-Type-Options": "nosniff",
} as const;

export function encodeNdjson(event: SteeringStreamEvent): string {
  return `${JSON.stringify(event)}\n`;
}
