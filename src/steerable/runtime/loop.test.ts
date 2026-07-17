import Anthropic from "@anthropic-ai/sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CapabilityRegistry, defineAction, defineSurface } from "@steerable/core";
import { DbActionLedger, type LedgerPersistence } from "@/steerable/ledger";

const coreMocks = vi.hoisted(() => ({ canUseTool: vi.fn() }));

vi.mock("@steerable/core", async (importOriginal) => {
  const original = await importOriginal<typeof import("@steerable/core")>();
  return {
    ...original,
    createEcosystemAdapter: (...args: Parameters<typeof original.createEcosystemAdapter>) => {
      const adapter = original.createEcosystemAdapter(...args);
      return {
        ...adapter,
        canUseTool: (invocation: Parameters<typeof adapter.canUseTool>[0]) => {
          coreMocks.canUseTool(invocation);
          return adapter.canUseTool(invocation);
        },
      };
    },
  };
});
vi.mock("@/core/settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/core/settings")>()),
  getSteeringAutonomy: vi.fn(async () => ({ userMinimumMode: null })),
}));
vi.mock("@/steerable/policy.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/steerable/policy.server")>()),
  listActiveGrants: vi.fn(async () => []),
}));
vi.mock("@/llm/caps", () => ({ recordUsage: vi.fn(async () => undefined) }));

import {
  buildLoopPrompt,
  DEFAULT_LOOP_MAX_ITERATIONS,
  DEFAULT_LOOP_TIME_BUDGET_MS,
  runWorkflowLoop,
} from "./loop.server";

const models = {
  classifier: "test-haiku",
  enrichment: "test-sonnet",
  agent: "test-sonnet",
} as Awaited<ReturnType<typeof import("@/core/settings").getLlmModels>>;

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

function response(
  content: Anthropic.ContentBlock[],
  stopReason: Anthropic.Message["stop_reason"],
): Anthropic.Message {
  return {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: "test-sonnet",
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: 10,
      output_tokens: 5,
      cache_creation_input_tokens: null,
      cache_read_input_tokens: null,
      server_tool_use: null,
      service_tier: null,
    },
    container: null,
  } as Anthropic.Message;
}

function fakeClient(responses: Anthropic.Message[], calls: Array<Record<string, unknown>>) {
  return {
    messages: {
      stream(params: Record<string, unknown>) {
        calls.push(structuredClone(params));
        const next = responses.shift();
        if (!next) throw new Error("unexpected model turn");
        return { finalMessage: async () => next };
      },
    },
  } as unknown as Anthropic;
}

function emptyRegistry() {
  const registry = new CapabilityRegistry({
    surfaces: [
      defineSurface({
        id: "test-surface",
        title: "Test",
        description: "Test",
        capabilities: [],
      }),
    ],
  });
  registry.registerSurface("test-surface");
  return registry;
}

describe("bounded workflow loop", () => {
  beforeEach(() => vi.clearAllMocks());

  it("prompts for high-throughput parallel work using the configured budgets", () => {
    const prompt = buildLoopPrompt("test-surface", {}, emptyRegistry());

    expect(prompt).not.toContain("Keep batches small");
    expect(prompt).toContain(`${DEFAULT_LOOP_TIME_BUDGET_MS / 1000} seconds`);
    expect(prompt).toContain(`${DEFAULT_LOOP_MAX_ITERATIONS} iterations`);
    expect(prompt).toContain("issue MANY tool calls per turn");
    expect(prompt).toContain("process entire lists");
    expect(prompt).toContain("watchlist__list_companies once");
    expect(prompt).toContain("Do not artificially split work into small batches");
    expect(prompt).toContain("one consolidated summary");
  });

  it("returns an unknown provider wire name to the model as an error tool_result", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const client = fakeClient(
      [
        response(
          [
            {
              type: "tool_use",
              id: "tool_1",
              name: "unknown__action",
              input: {},
            } as Anthropic.ToolUseBlock,
          ],
          "tool_use",
        ),
        response(
          [{ type: "text", text: "That action is not available." } as Anthropic.TextBlock],
          "end_turn",
        ),
      ],
      calls,
    );
    const events: unknown[] = [];
    await runWorkflowLoop({
      message: "do the unknown thing",
      history: [],
      facts: {},
      surfaceId: "test-surface",
      registry: emptyRegistry(),
      ledger: await DbActionLedger.load({ persistence: persistence() }),
      emit: (event) => events.push(event),
      client,
      models,
    });
    const secondMessages = calls[1].messages as Anthropic.MessageParam[];
    const toolResult = (secondMessages.at(-1)?.content as Anthropic.ToolResultBlockParam[])[0];
    expect(toolResult).toMatchObject({ is_error: true });
    expect(toolResult.content).toContain("Unknown provider tool name");
    expect(events).toContainEqual(
      expect.objectContaining({ type: "message", text: "That action is not available." }),
    );
  });

  it("converts needs-approval into the durable held/resume event", async () => {
    let executions = 0;
    const schema = {
      parse: (input: unknown) => input as Record<string, never>,
      jsonSchema: { type: "object", additionalProperties: false },
    };
    const registry = new CapabilityRegistry({
      actions: [
        defineAction({
          id: "ops.delete_record",
          title: "Delete record",
          description: "Destructive test action",
          params: schema,
          reads: [],
          writes: [],
          risk: "destructive",
          reversibility: { kind: "snapshot" },
          effects: { external: true, cost: "none", sensitive: false },
          confirmation: "policy",
          preconditions: [],
          guidance: "Requires approval",
          examples: [{ user: "delete it", params: {} }],
          execute: () => {
            executions += 1;
          },
        }),
      ],
      surfaces: [
        defineSurface({
          id: "test-surface",
          title: "Test",
          description: "Test",
          capabilities: ["ops.delete_record"],
        }),
      ],
    });
    registry.registerSurface("test-surface");
    const events: unknown[] = [];
    await runWorkflowLoop({
      message: "delete it",
      history: [],
      surfaceId: "test-surface",
      registry,
      ledger: await DbActionLedger.load({ persistence: persistence() }),
      emit: (event) => events.push(event),
      client: fakeClient(
        [
          response(
            [
              {
                type: "tool_use",
                id: "tool_1",
                name: "ops__delete_record",
                input: {},
              } as Anthropic.ToolUseBlock,
            ],
            "tool_use",
          ),
        ],
        [],
      ),
      models,
    });
    expect(executions).toBe(0);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "held", planPreview: false }),
    );
  });

  it("stops legibly at iteration and time budgets while preserving prior work language", async () => {
    const iterationEvents: Array<{ type: string; message?: string }> = [];
    await runWorkflowLoop({
      message: "keep trying",
      history: [],
      surfaceId: "test-surface",
      registry: emptyRegistry(),
      ledger: await DbActionLedger.load({ persistence: persistence() }),
      emit: (event) => iterationEvents.push(event as { type: string; message?: string }),
      client: fakeClient(
        [
          response(
            [
              {
                type: "tool_use",
                id: "tool_1",
                name: "unknown.action",
                input: {},
              } as Anthropic.ToolUseBlock,
            ],
            "tool_use",
          ),
        ],
        [],
      ),
      models,
      maxIterations: 1,
    });
    expect(iterationEvents.at(-1)?.message).toContain("safety limit");
    expect(iterationEvents.at(-1)?.message).toContain("undoable");

    const timeEvents: Array<{ type: string; message?: string }> = [];
    const ticks = [0, 12_000];
    await runWorkflowLoop({
      message: "keep trying",
      history: [],
      surfaceId: "test-surface",
      registry: emptyRegistry(),
      ledger: await DbActionLedger.load({ persistence: persistence() }),
      emit: (event) => timeEvents.push(event as { type: string; message?: string }),
      client: fakeClient([], []),
      models,
      timeBudgetMs: 12_000,
      now: () => ticks.shift() ?? 12_000,
    });
    expect(timeEvents.at(-1)?.message).toContain("12-second time budget");
    expect(timeEvents.at(-1)?.message).toContain(
      "Completed actions remain visible and undoable",
    );
  });

  it("translates a wire name before authorization, execution, and ledger recording", async () => {
    let executions = 0;
    const schema = {
      parse: (input: unknown) => input as Record<string, never>,
      jsonSchema: { type: "object", additionalProperties: false },
    };
    const registry = new CapabilityRegistry({
      actions: [
        defineAction({
          id: "ops.run_task",
          title: "Run task",
          description: "Runs one test task",
          params: schema,
          reads: [],
          writes: [],
          risk: "safe",
          reversibility: { kind: "undoable" },
          effects: { external: false, cost: "none", sensitive: false },
          confirmation: "never",
          preconditions: [],
          guidance: "Run it",
          examples: [{ user: "run it", params: {} }],
          execute: async () => {
            executions += 1;
            return { ok: true };
          },
          undo: async () => ({ ok: true }),
        }),
      ],
      surfaces: [
        defineSurface({
          id: "test-surface",
          title: "Test",
          description: "Test",
          capabilities: ["ops.run_task"],
        }),
      ],
    });
    registry.registerSurface("test-surface");
    const getAction = vi.spyOn(registry, "getAction");
    const ledger = await DbActionLedger.load({ persistence: persistence() });
    await runWorkflowLoop({
      message: "run it",
      history: [],
      surfaceId: "test-surface",
      registry,
      ledger,
      emit: vi.fn(),
      client: fakeClient(
        [
          response(
            [
              {
                type: "tool_use",
                id: "tool_1",
                name: "ops__run_task",
                input: {},
              } as Anthropic.ToolUseBlock,
            ],
            "tool_use",
          ),
          response([{ type: "text", text: "Done." } as Anthropic.TextBlock], "end_turn"),
        ],
        [],
      ),
      models,
    });

    expect(executions).toBe(1);
    expect(coreMocks.canUseTool).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: "ops.run_task" }),
    );
    expect(getAction).toHaveBeenCalledWith("ops.run_task");
    expect(getAction).not.toHaveBeenCalledWith("ops__run_task");
    expect(ledger.getRecords()).toHaveLength(1);
    expect(ledger.getRecords()[0]?.steps[0]?.actionId).toBe("ops.run_task");
  });

  it("never sends dotted tool names to the provider", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const registry = new CapabilityRegistry({
      actions: [
        defineAction({
          id: "ops.run_task",
          title: "Run task",
          description: "Runs one test task",
          params: {
            parse: (input: unknown) => input as Record<string, never>,
            jsonSchema: { type: "object", additionalProperties: false },
          },
          reads: [],
          writes: [],
          risk: "safe",
          reversibility: { kind: "undoable" },
          effects: { external: false, cost: "none", sensitive: false },
          confirmation: "never",
          preconditions: [],
          guidance: "Run it",
          examples: [{ user: "run it", params: {} }],
          execute: async () => ({ ok: true }),
          undo: async () => ({ ok: true }),
        }),
      ],
      surfaces: [
        defineSurface({
          id: "test-surface",
          title: "Test",
          description: "Test",
          capabilities: ["ops.run_task"],
        }),
      ],
    });
    registry.registerSurface("test-surface");
    await runWorkflowLoop({
      message: "answer only",
      history: [],
      surfaceId: "test-surface",
      registry,
      ledger: await DbActionLedger.load({ persistence: persistence() }),
      emit: vi.fn(),
      client: fakeClient(
        [response([{ type: "text", text: "Done." } as Anthropic.TextBlock], "end_turn")],
        calls,
      ),
      models,
    });

    const tools = calls[0]?.tools as Anthropic.Tool[];
    expect(tools.map((tool) => tool.name)).toContain("ops__run_task");
    expect(tools.every((tool) => /^[a-zA-Z0-9_-]{1,128}$/.test(tool.name))).toBe(true);
    expect(tools.every((tool) => !tool.name.includes("."))).toBe(true);
  });
});
