import type { CapabilityRegistry } from "@steerable/core";

export const STEERING_ROUTE_CLASSES = [
  "answer",
  "single_action",
  "action_chain",
  "workflow_loop",
  "clarification",
  "refusal",
] as const;

export type SteeringRouteClass = (typeof STEERING_ROUTE_CLASSES)[number];

export interface RoutedAction {
  id: string;
  params: unknown;
}

export interface RoutedReadTool {
  id: string;
  params: unknown;
}

export interface UndoDirective {
  kind: "undo";
  scope: "last_step" | "all";
}

export interface SteeringRoute {
  routeClass: SteeringRouteClass;
  source: "deterministic" | "model";
  actions?: RoutedAction[];
  readTools?: RoutedReadTool[];
  answer?: string;
  clarification?: string;
  refusal?: string;
  escalationReason?: string;
  directive?: UndoDirective;
}

export interface RouterContext {
  registry: CapabilityRegistry;
  surfaceId: string;
  facts?: Record<string, unknown> | null;
  history?: Array<{ role: "user" | "assistant"; content: string }>;
}
