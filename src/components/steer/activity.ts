import type {
  CrossSurfaceStatus,
  HeldGateCopy,
  PlanStep,
  SteeringStepStatus,
} from "@/steerable/runtime/events";

export interface ActivityStep {
  stepId: string;
  actionId: string;
  title: string;
  status: SteeringStepStatus;
  error?: string;
  undoAvailable: boolean;
}

export interface HeldState {
  boundary: number;
  gate: HeldGateCopy;
  planSteps: PlanStep[];
  planPreview: boolean;
  grantEligible: boolean;
}

export interface ActivityInvocation {
  invocationId: string;
  steps: ActivityStep[];
  held?: HeldState;
  crossSurface?: {
    status: CrossSurfaceStatus;
    targetSurfaceId: string;
    message: string;
    retryable: boolean;
  };
}

const ACTIVE_STEP_STATUSES = new Set<SteeringStepStatus>(["pending", "executing", "held"]);

export function needsActivityAttention(invocation: ActivityInvocation): boolean {
  return (
    invocation.held !== undefined ||
    invocation.steps.some((step) => ACTIVE_STEP_STATUSES.has(step.status)) ||
    invocation.crossSurface?.status === "waiting" ||
    invocation.crossSurface?.status === "continuing" ||
    invocation.crossSurface?.retryable === true
  );
}

export function partitionActivityInvocations(
  invocations: ActivityInvocation[],
  options: { showOlder?: boolean; visibleLimit?: number } = {},
) {
  const attention: ActivityInvocation[] = [];
  const archived: ActivityInvocation[] = [];
  for (const invocation of invocations) {
    (needsActivityAttention(invocation) ? attention : archived).push(invocation);
  }

  const newestFirst = archived.toReversed();
  const visibleLimit = options.visibleLimit ?? 5;
  return {
    attention,
    archived: newestFirst,
    visibleArchived: options.showOlder ? newestFirst : newestFirst.slice(0, visibleLimit),
    olderCount: Math.max(0, newestFirst.length - visibleLimit),
  };
}

export function summarizeActivityInvocation(invocation: ActivityInvocation): {
  title: string;
  status: "completed" | "declined" | "failed" | "undone";
} {
  const titleCounts = new Map<string, number>();
  for (const step of invocation.steps) {
    titleCounts.set(step.title, (titleCounts.get(step.title) ?? 0) + 1);
  }
  const title =
    [...titleCounts]
      .map(([stepTitle, count]) => `${stepTitle}${count > 1 ? ` ×${count}` : ""}`)
      .join(" · ") || "Activity";
  const statuses = invocation.steps.map((step) => step.status);
  const status = statuses.includes("failed")
    ? "failed"
    : statuses.includes("declined")
      ? "declined"
      : statuses.length > 0 && statuses.every((candidate) => candidate === "undone")
        ? "undone"
        : "completed";
  return { title, status };
}
