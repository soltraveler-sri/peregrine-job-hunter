import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CapabilityRegistry,
  defineAction,
  defineSurface,
  type RegistryDeclarations,
} from "@steerable/core";
import { DbActionLedger, type LedgerPersistence } from "@/steerable/ledger";

vi.mock("@/core/settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/core/settings")>()),
  getSteeringAutonomy: vi.fn(async () => ({ userMinimumMode: null })),
}));
vi.mock("@/steerable/policy.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/steerable/policy.server")>()),
  listActiveGrants: vi.fn(async () => []),
  issueGrant: vi.fn(async () => ({ id: "grant", subjectActionId: "test.gated" })),
}));

import {
  executeActionProposal,
  resumeCrossSurfaceInvocation,
  resumeHeldInvocation,
  selectExecutionPath,
} from "./execution.server";
import { encodeNdjson } from "./events";

function persistence(): LedgerPersistence {
  return {
    load: vi.fn(async () => ({ invocations: [], steps: [] })),
    insertInvocation: vi.fn(async () => undefined),
    insertSteps: vi.fn(async () => undefined),
    appendPolicyDecision: vi.fn(async () => undefined),
    setApproval: vi.fn(async () => undefined),
    updateStep: vi.fn(async () => undefined),
    appendDisclosure: vi.fn(async () => undefined),
    appendUndoAttempt: vi.fn(async () => undefined),
    replaceUndoAttempt: vi.fn(async () => undefined),
  };
}

function testRegistry(calls: { prefix: number; gated: number }) {
  const schema = {
    parse: (input: unknown) => input as Record<string, never>,
    jsonSchema: { type: "object", additionalProperties: false },
  };
  const declarations: RegistryDeclarations = {
    actions: [
      defineAction({
        id: "test.run_prefix",
        title: "Safe prefix",
        description: "Runs first.",
        params: schema,
        reads: [],
        writes: [],
        risk: "safe",
        reversibility: { kind: "undoable" },
        effects: { external: false, cost: "none", sensitive: false },
        confirmation: "never",
        preconditions: [],
        guidance: "Run directly.",
        examples: [{ user: "run prefix", params: {} }],
        execute: () => {
          calls.prefix += 1;
          return { prefix: true };
        },
        undo: () => undefined,
      }),
      defineAction({
        id: "test.delete_target",
        title: "Gated suffix",
        description: "Requires review.",
        params: schema,
        reads: [],
        writes: [],
        risk: "destructive",
        reversibility: { kind: "snapshot" },
        effects: { external: true, cost: "none", sensitive: false },
        confirmation: "policy",
        preconditions: [],
        guidance: "Hold at policy boundary.",
        examples: [{ user: "run gated", params: {} }],
        execute: () => {
          calls.gated += 1;
          return { gated: true };
        },
      }),
    ],
    surfaces: [
      defineSurface({
        id: "test-surface",
        title: "Test",
        description: "Test surface",
        capabilities: ["test.run_prefix", "test.delete_target"],
      }),
    ],
  };
  const registry = new CapabilityRegistry(declarations);
  registry.registerSurface("test-surface");
  return registry;
}

async function heldFixture() {
  const calls = { prefix: 0, gated: 0 };
  const registry = testRegistry(calls);
  const ledger = await DbActionLedger.load({ persistence: persistence() });
  const events: unknown[] = [];
  const execution = await executeActionProposal(
    {
      message: "run both",
      surfaceId: "test-surface",
      registry,
      ledger,
      emit: (event) => events.push(event),
      route: { routeClass: "action_chain", source: "deterministic" },
    },
    [
      { id: "test.run_prefix", params: {} },
      { id: "test.delete_target", params: {} },
    ],
  );
  return { calls, registry, ledger, events, execution };
}

function crossSurfaceRegistry(
  calls: { prefix: number; navigate: number; destination: number },
  options: { destinationCapability?: boolean } = {},
) {
  const empty = {
    parse: (input: unknown) => input as Record<string, never>,
    jsonSchema: { type: "object", additionalProperties: false },
  };
  const navigation = {
    parse: (input: unknown) => {
      if ((input as { surface?: unknown })?.surface !== "destination") {
        throw new Error("surface must be destination");
      }
      return { surface: "destination" };
    },
    jsonSchema: {
      type: "object",
      properties: { surface: { const: "destination" } },
      required: ["surface"],
      additionalProperties: false,
    },
  };
  const destinationAction = defineAction({
    id: "test.finish_destination",
    title: "Finish at destination",
    description: "Runs only after destination readiness.",
    params: empty,
    reads: [],
    writes: [],
    risk: "safe",
    reversibility: { kind: "undoable" },
    effects: { external: false, cost: "none", sensitive: false },
    confirmation: "never",
    preconditions: ["surface:destination"],
    guidance: "Run at destination.",
    examples: [{ user: "finish there", params: {} }],
    execute: () => {
      calls.destination += 1;
      return { completed: true };
    },
    undo: () => undefined,
  });
  const registry = new CapabilityRegistry({
    actions: [
      defineAction({
        id: "test.run_prefix",
        title: "Safe prefix",
        description: "Runs before navigation.",
        params: empty,
        reads: [],
        writes: [],
        risk: "safe",
        reversibility: { kind: "undoable" },
        effects: { external: false, cost: "none", sensitive: false },
        confirmation: "never",
        preconditions: [],
        guidance: "Run first.",
        examples: [{ user: "run first", params: {} }],
        execute: () => {
          calls.prefix += 1;
          return { prefix: true };
        },
        undo: () => undefined,
      }),
      defineAction({
        id: "nav.open_surface",
        title: "Open destination",
        description: "Produces a declared navigation directive.",
        params: navigation,
        reads: [],
        writes: [],
        risk: "safe",
        reversibility: { kind: "undoable" },
        effects: { external: false, cost: "none", sensitive: false },
        confirmation: "never",
        preconditions: [],
        guidance: "Navigate by declared ID.",
        examples: [{ user: "open destination", params: { surface: "destination" } }],
        execute: () => {
          calls.navigate += 1;
          return { kind: "navigate", surface: "destination", priorSurface: "source" };
        },
        undo: () => undefined,
      }),
      destinationAction,
    ],
    surfaces: [
      defineSurface({
        id: "source",
        title: "Source",
        description: "Source surface",
        location: { path: "/source" },
        capabilities: ["test.run_prefix", "nav.open_surface"],
      }),
      defineSurface({
        id: "destination",
        title: "Destination",
        description: "Destination surface",
        location: { path: "/destination" },
        capabilities: [
          "nav.open_surface",
          ...(options.destinationCapability === false ? [] : [destinationAction.id]),
        ],
      }),
    ],
  });
  registry.registerSurface("source");
  return registry;
}

async function crossSurfaceFixture() {
  const calls = { prefix: 0, navigate: 0, destination: 0 };
  const registry = crossSurfaceRegistry(calls);
  const ledger = await DbActionLedger.load({ persistence: persistence() });
  const events: unknown[] = [];
  const execution = await executeActionProposal(
    {
      message: "run here, open destination, and finish there",
      surfaceId: "source",
      registry,
      ledger,
      emit: (event) => events.push(event),
      route: { routeClass: "action_chain", source: "deterministic" },
    },
    [
      { id: "test.run_prefix", params: {} },
      { id: "nav.open_surface", params: { surface: "destination" } },
      { id: "test.finish_destination", params: {} },
    ],
  );
  return { calls, registry, ledger, events, execution };
}

describe("execution path selection", () => {
  it("maps route class and policy outcome without allowing read/refusal execution", () => {
    expect(selectExecutionPath({ routeClass: "answer", source: "deterministic" })).toBe(
      "answer",
    );
    expect(
      selectExecutionPath(
        { routeClass: "single_action", source: "model" },
        { finalMode: "Instant execution" },
      ),
    ).toBe("direct");
    expect(
      selectExecutionPath(
        { routeClass: "action_chain", source: "model" },
        { finalMode: "Optimistic chain" },
      ),
    ).toBe("chain");
    expect(
      selectExecutionPath(
        { routeClass: "action_chain", source: "model" },
        { finalMode: "Gated suffix" },
      ),
    ).toBe("held");
    expect(
      selectExecutionPath(
        { routeClass: "single_action", source: "model" },
        { finalMode: "Read-only" },
      ),
    ).toBe("read_only");
    expect(
      selectExecutionPath(
        { routeClass: "single_action", source: "model" },
        { finalMode: "Refuse / hand off" },
      ),
    ).toBe("refusal");
  });
});

describe("durable held boundary", () => {
  beforeEach(() => vi.clearAllMocks());

  it("executes only the eligible prefix, persists the suffix, then resumes only held scope", async () => {
    const fixture = await heldFixture();
    expect(fixture.calls).toEqual({ prefix: 1, gated: 0 });
    const record = fixture.execution.result.record;
    expect(record.steps.map((step) => step.status)).toEqual(["succeeded", "held"]);
    expect(record.approval.status).toBe("pending");
    expect(fixture.events).toContainEqual(
      expect.objectContaining({ type: "held", invocationId: record.recordId, boundary: 1 }),
    );

    await resumeHeldInvocation({
      invocationId: record.recordId,
      decision: "approve",
      ledger: fixture.ledger,
      registry: fixture.registry,
      emit: () => undefined,
    });
    expect(fixture.calls).toEqual({ prefix: 1, gated: 1 });
    expect(record.steps.map((step) => step.status)).toEqual(["succeeded", "succeeded"]);
    expect(record.approval.status).toBe("approved");
  });

  it("declines only held work and preserves the prefix undo handle", async () => {
    const fixture = await heldFixture();
    const record = fixture.execution.result.record;
    await resumeHeldInvocation({
      invocationId: record.recordId,
      decision: "decline",
      ledger: fixture.ledger,
      registry: fixture.registry,
      emit: () => undefined,
    });
    expect(fixture.calls).toEqual({ prefix: 1, gated: 0 });
    expect(record.approval.status).toBe("declined");
    expect(record.steps[0].status).toBe("succeeded");
    expect(record.steps[0].undo).toMatchObject({ status: "available" });
    expect(record.steps[1].status).toBe("skipped");
  });

  it("fails revalidation against a registry where the held action disappeared", async () => {
    const fixture = await heldFixture();
    const missing = new CapabilityRegistry({
      surfaces: [
        defineSurface({
          id: "test-surface",
          title: "Test",
          description: "Test",
          capabilities: [],
        }),
      ],
    });
    await expect(
      resumeHeldInvocation({
        invocationId: fixture.execution.result.recordId,
        decision: "approve",
        ledger: fixture.ledger,
        registry: missing,
        emit: () => undefined,
      }),
    ).rejects.toThrow("Unknown action");
    expect(fixture.calls.gated).toBe(0);
  });
});

describe("cross-surface continuation", () => {
  beforeEach(() => vi.clearAllMocks());

  it("executes the real navigation prefix, then resumes only persisted held steps", async () => {
    const fixture = await crossSurfaceFixture();
    const record = fixture.execution.result.record;
    expect(fixture.calls).toEqual({ prefix: 1, navigate: 1, destination: 0 });
    expect(record.steps.map((step) => step.status)).toEqual(["succeeded", "succeeded", "held"]);
    expect(record.approval).toMatchObject({ status: "pending", reason: "cross-surface" });
    expect(fixture.events).toContainEqual(
      expect.objectContaining({
        type: "navigation",
        surface: "destination",
        continuation: true,
      }),
    );

    await resumeCrossSurfaceInvocation({
      invocationId: record.recordId,
      mode: "registered",
      surfaceRegistered: "destination",
      ledger: fixture.ledger,
      registry: fixture.registry,
      emit: () => undefined,
    });
    expect(fixture.calls).toEqual({ prefix: 1, navigate: 1, destination: 1 });
    expect(record.steps.map((step) => step.status)).toEqual([
      "succeeded",
      "succeeded",
      "succeeded",
    ]);
  });

  it("times out legibly without disturbing prefix undo, then retries with full revalidation", async () => {
    const fixture = await crossSurfaceFixture();
    const record = fixture.execution.result.record;
    const prefixUndo = record.steps[0].undo;
    const events: unknown[] = [];
    await resumeCrossSurfaceInvocation({
      invocationId: record.recordId,
      mode: "timeout",
      ledger: fixture.ledger,
      registry: fixture.registry,
      emit: (event) => events.push(event),
    });
    expect(fixture.calls.destination).toBe(0);
    expect(record.steps[0].undo).toEqual(prefixUndo);
    expect(record.steps[2]).toMatchObject({
      status: "failed",
      executionResult: { errorCode: "surface_readiness_timeout" },
    });
    expect(events).toContainEqual(
      expect.objectContaining({ type: "cross_surface", status: "failed", retryable: true }),
    );

    await resumeCrossSurfaceInvocation({
      invocationId: record.recordId,
      mode: "retry",
      surfaceRegistered: "destination",
      ledger: fixture.ledger,
      registry: fixture.registry,
      emit: () => undefined,
    });
    expect(fixture.calls).toEqual({ prefix: 1, navigate: 1, destination: 1 });
    expect(record.steps[2].status).toBe("succeeded");
  });

  it("fails when destination capabilities are unavailable and requires explicit retry", async () => {
    const fixture = await crossSurfaceFixture();
    const record = fixture.execution.result.record;
    const unavailable = crossSurfaceRegistry(fixture.calls, {
      destinationCapability: false,
    });
    const events: unknown[] = [];
    await resumeCrossSurfaceInvocation({
      invocationId: record.recordId,
      mode: "registered",
      surfaceRegistered: "destination",
      ledger: fixture.ledger,
      registry: unavailable,
      emit: (event) => events.push(event),
    });
    expect(fixture.calls.destination).toBe(0);
    expect(record.steps[2]).toMatchObject({
      status: "failed",
      executionResult: { errorCode: "destination_revalidation_failed" },
    });
    await expect(
      resumeCrossSurfaceInvocation({
        invocationId: record.recordId,
        mode: "registered",
        surfaceRegistered: "destination",
        ledger: fixture.ledger,
        registry: fixture.registry,
        emit: () => undefined,
      }),
    ).rejects.toThrow(/Retry is required/);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "cross_surface", status: "failed" }),
    );
  });

  it("cancels legibly when a different declared surface registers", async () => {
    const fixture = await crossSurfaceFixture();
    const record = fixture.execution.result.record;
    const events: unknown[] = [];
    await resumeCrossSurfaceInvocation({
      invocationId: record.recordId,
      mode: "canceled",
      surfaceRegistered: "source",
      ledger: fixture.ledger,
      registry: fixture.registry,
      emit: (event) => events.push(event),
    });
    expect(fixture.calls.destination).toBe(0);
    expect(record.approval.status).toBe("canceled");
    expect(events).toContainEqual(
      expect.objectContaining({ type: "cross_surface", status: "canceled", retryable: true }),
    );
  });

  it("expires an untouched continuation on its next server touch", async () => {
    const fixture = await crossSurfaceFixture();
    const record = fixture.execution.result.record;
    const heldAt = Date.parse(record.approval.updatedAt);
    await resumeCrossSurfaceInvocation({
      invocationId: record.recordId,
      mode: "registered",
      surfaceRegistered: "destination",
      ledger: fixture.ledger,
      registry: fixture.registry,
      emit: () => undefined,
      now: () => new Date(heldAt + 7_000),
    });
    expect(fixture.calls.destination).toBe(0);
    expect(record.approval).toMatchObject({
      status: "expired",
      reason: "cross_surface_expired",
    });
  });
});

describe("NDJSON contract", () => {
  it("serializes one complete event per line", () => {
    expect(
      encodeNdjson({
        type: "held",
        invocationId: "inv_1",
        boundary: 2,
        gate: {
          mode: "Plan preview",
          title: "Review 2 planned steps",
          description: "Two writes",
          effects: [],
          undoImplications: "Completed work stays undoable.",
        },
        planSteps: [
          {
            stepId: "step_1",
            actionId: "test.run_prefix",
            title: "Safe prefix",
            description: "Runs first.",
            params: {},
          },
        ],
        planPreview: true,
        grantEligible: false,
      }),
    ).toMatchInlineSnapshot(
      `"{\"type\":\"held\",\"invocationId\":\"inv_1\",\"boundary\":2,\"gate\":{\"mode\":\"Plan preview\",\"title\":\"Review 2 planned steps\",\"description\":\"Two writes\",\"effects\":[],\"undoImplications\":\"Completed work stays undoable.\"},\"planSteps\":[{\"stepId\":\"step_1\",\"actionId\":\"test.run_prefix\",\"title\":\"Safe prefix\",\"description\":\"Runs first.\",\"params\":{}}],\"planPreview\":true,\"grantEligible\":false}\n"`,
    );
  });
});
