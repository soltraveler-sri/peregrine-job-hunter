import {
  createSteerableRuntime,
  type SteerableRuntimeOptions,
} from "@steerable/react";
import {
  defineAction,
  defineSurface,
  emptyParamsSchema,
  type RegistryDeclarations,
} from "@steerable/core";
import { describe, expect, it } from "vitest";

function declarations(actionId = "editor.apply_change"): RegistryDeclarations {
  return {
    actions: [
      defineAction({
        id: actionId,
        title: "Apply change",
        description: "Applies one local editor change.",
        params: emptyParamsSchema,
        reads: ["editor.document"],
        writes: ["editor.document"],
        risk: "safe",
        reversibility: { kind: "undoable" },
        effects: { external: false, cost: "none", sensitive: false },
        confirmation: "never",
        preconditions: [],
        execute: () => undefined,
        undo: () => undefined,
        guidance: "Use for the requested local editor change.",
        examples: [{ user: "apply the change", params: {} }],
      }),
    ],
    surfaces: [
      defineSurface({
        id: "editor",
        title: "Editor",
        description: "The editor surface.",
        capabilities: [actionId],
      }),
    ],
  };
}

describe("@steerable/react runtime", () => {
  it("tracks an executed action through the React-facing runtime state source", async () => {
    const runtime = createSteerableRuntime({ declarations: declarations() });
    runtime.registry.registerSurface("editor");

    const result = await runtime.executeAction({
      intent: "apply change",
      surfaceId: "editor",
      posture: "creative-tool",
      actionId: "editor.apply_change",
      params: {},
    }).done;

    expect(result.status).toBe("succeeded");
    expect(runtime.getSnapshot().records).toHaveLength(1);
    expect(runtime.getSnapshot().pendingApproval).toBeNull();
  });

  it("exposes a product approval request until the product resolves it", async () => {
    let approve: (() => void) | undefined;
    const gatedDeclarations = declarations();
    const action = gatedDeclarations.actions?.[0];
    if (!action) throw new Error("Expected the test declaration.");
    action.risk = "mutating";
    action.confirmation = "always";

    const options: SteerableRuntimeOptions = {
      declarations: gatedDeclarations,
      approvalHook: () => new Promise((resolve) => {
        approve = () => resolve({ status: "approved" });
      }),
    };
    const runtime = createSteerableRuntime(options);
    runtime.registry.registerSurface("editor");
    const run = runtime.executeAction({
      intent: "apply gated change",
      surfaceId: "editor",
      posture: "creative-tool",
      actionId: "editor.apply_change",
      params: {},
    });

    expect(runtime.getSnapshot().pendingApproval?.heldSteps[0]?.actionId).toBe("editor.apply_change");
    approve?.();
    await expect(run.done).resolves.toMatchObject({ status: "succeeded" });
    expect(runtime.getSnapshot().pendingApproval).toBeNull();
  });
});
