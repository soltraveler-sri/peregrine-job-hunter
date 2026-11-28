import Anthropic from "@anthropic-ai/sdk";
import {
  createEcosystemAdapter,
  type CapabilityRegistry,
  type EcosystemToolContext,
} from "@steerable/core";
import { getLlmModels, getSteeringAutonomy } from "@/core/settings";
import {
  effortConfig,
  providerForModel,
  resolveLlmConfig,
  thinkingConfig,
} from "@/llm/model-config";
import { getEnv, requireEnv } from "@/env";
import { recordUsage } from "@/llm/caps";
import { DbActionLedger } from "@/steerable/ledger";
import {
  buildPolicyInputs,
  listActiveGrants,
  STEERING_POSTURE,
} from "@/steerable/policy.server";
import type { SteeringRoute } from "@/steerable/router";
import { getLiveSurfacePromptFragment } from "@/steerable/surface-prompt";
import { executeActionProposal, type EmitSteeringEvent } from "./execution.server";

export const DEFAULT_LOOP_MAX_ITERATIONS = 40;

const SINGLE_STEP_STILL_WORKS =
  "single-step requests still work, and your Claude Code can drive Peregrine via the repo's skills.";

/**
 * Why the multi-step loop cannot run with this agent model, or null when it
 * can. The loop is Anthropic-wire-format throughout (tool_use / tool_result
 * blocks, adaptive thinking, streaming keep-alive), so it needs an Anthropic
 * API model and ANTHROPIC_API_KEY. The other steering calls (router, answer
 * synthesis) run on any provider, the claude-cli one included.
 */
export function loopUnavailableMessage(agentModel: string): string | null {
  const provider = providerForModel(agentModel);
  if (provider === "openai" || provider === "claude-cli") {
    return `Multi-step steering runs on the Anthropic API only; LLM_AGENT_MODEL is "${agentModel}". Set LLM_AGENT_MODEL to a claude-* API model and ANTHROPIC_API_KEY to use it; ${SINGLE_STEP_STILL_WORKS}`;
  }
  if (!getEnv().ANTHROPIC_API_KEY) {
    return `Multi-step steering needs ANTHROPIC_API_KEY; ${SINGLE_STEP_STILL_WORKS}`;
  }
  return null;
}
export const DEFAULT_LOOP_TIME_BUDGET_MS = 240_000;
export const LOOP_MAX_TOKENS = 64_000;

const PROVIDER_TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;

export interface WorkflowLoopOptions {
  message: string;
  history: Array<{ role: "user" | "assistant"; content: string }>;
  facts?: Record<string, unknown> | null;
  surfaceId: string;
  registry: CapabilityRegistry;
  ledger: DbActionLedger;
  emit: EmitSteeringEvent;
  client?: Anthropic;
  models?: Awaited<ReturnType<typeof getLlmModels>>;
  maxIterations?: number;
  timeBudgetMs?: number;
  now?: () => number;
}

export async function runWorkflowLoop(options: WorkflowLoopOptions): Promise<void> {
  const { registry, surfaceId, ledger, emit, message, history, facts } = options;
  const maxIterations = options.maxIterations ?? DEFAULT_LOOP_MAX_ITERATIONS;
  const timeBudgetMs = options.timeBudgetMs ?? DEFAULT_LOOP_TIME_BUDGET_MS;
  const now = options.now ?? Date.now;
  const startedAt = now();
  const models = options.models ?? (await getLlmModels());
  const unavailable = options.client ? null : loopUnavailableMessage(models.agent);
  if (unavailable) {
    emit({ type: "error", message: unavailable });
    return;
  }
  const client =
    options.client ??
    new Anthropic({
      apiKey: requireEnv("ANTHROPIC_API_KEY"),
      timeout: timeBudgetMs,
      maxRetries: 1,
    });
  const adapter = createEcosystemAdapter(registry, STEERING_POSTURE);
  const { tools, registryIdByWireName } = buildLoopToolSet(registry, adapter.toolSchemas);
  const [userSetting, grants] = await Promise.all([getSteeringAutonomy(), listActiveGrants()]);
  const policyInputs = buildPolicyInputs({
    surfaceId,
    userSetting,
    grants,
    availability: registry,
  });
  const toolContext: EcosystemToolContext = {
    surfaceId,
    overrides: policyInputs.overrides,
    grants: policyInputs.grants,
    runtimeSignalDemotions: policyInputs.runtimeSignalDemotions,
    userMinimumMode: policyInputs.userMinimumMode,
    now: policyInputs.now,
    sessionId: policyInputs.sessionId,
    allowGrantsToRaiseAutonomy: policyInputs.allowGrantsToRaiseAutonomy,
    recordable: policyInputs.recordable,
  };
  const messages: Anthropic.MessageParam[] = [
    ...history.slice(-12).map((entry) => ({ role: entry.role, content: entry.content })),
    { role: "user", content: message },
  ];
  let totalIn = 0;
  let totalOut = 0;
  let mutated = false;
  let lastInvocationId: string | undefined;

  for (let turn = 1; turn <= maxIterations; turn += 1) {
    const elapsed = now() - startedAt;
    if (elapsed >= timeBudgetMs) {
      emit({
        type: "error",
        invocationId: lastInvocationId,
        recoverable: true,
        message: `${loopBudgetMessage(timeBudgetMs)} Completed actions remain visible and undoable; ask to continue the remaining work.`,
      });
      return;
    }
    const remaining = Math.max(1, timeBudgetMs - elapsed);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), remaining);
    let response: Anthropic.Message;
    try {
      const stream = client.messages.stream(
        {
          model: models.agent,
          max_tokens: LOOP_MAX_TOKENS,
          ...thinkingConfig(models.agent),
          output_config: { ...effortConfig(resolveLlmConfig().agent) },
          system: buildLoopPrompt(surfaceId, facts, registry),
          tools,
          messages,
        },
        { signal: controller.signal },
      );
      response = await stream.finalMessage();
    } catch (error) {
      if (controller.signal.aborted) {
        emit({
          type: "error",
          invocationId: lastInvocationId,
          recoverable: true,
          message: `${loopBudgetMessage(timeBudgetMs)} Completed actions remain visible and undoable; ask to continue.`,
        });
        return;
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }

    totalIn += response.usage.input_tokens;
    totalOut += response.usage.output_tokens;
    await recordUsage(
      "agent",
      models.agent,
      response.usage.input_tokens,
      response.usage.output_tokens,
      { countCalls: 1 },
    );
    emit({
      type: "tokens",
      turn,
      turnIn: response.usage.input_tokens,
      turnOut: response.usage.output_tokens,
      totalIn,
      totalOut,
    });
    const toolUses = response.content.filter(
      (block): block is Anthropic.ToolUseBlock => block.type === "tool_use",
    );
    if (response.stop_reason === "max_tokens") {
      console.error(
        `steering workflow loop turn ${turn} truncated at 64000 max_tokens — continuing completed tool calls only`,
      );
      emit({
        type: "message",
        kind: "note",
        text: "A workflow turn hit its output ceiling; completed tool calls are being preserved before continuing.",
      });
    }
    if (response.stop_reason !== "tool_use" && response.stop_reason !== "max_tokens") {
      const reply = response.content
        .filter((block): block is Anthropic.TextBlock => block.type === "text")
        .map((block) => block.text)
        .join("\n")
        .trim();
      if (reply) emit({ type: "message", kind: "answer", text: reply });
      emit({ type: "done", invocationId: lastInvocationId, mutated, reply });
      return;
    }

    messages.push({ role: "assistant", content: response.content });
    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const block of toolUses) {
      const registryId = registryIdByWireName.get(block.name);
      if (!registryId) {
        results.push({
          type: "tool_result",
          tool_use_id: block.id,
          is_error: true,
          content: `Unknown provider tool name "${block.name}". Use one of the supplied tool names exactly.`,
        });
        continue;
      }

      const readTool = registry.getReadTool(registryId);
      if (readTool) {
        try {
          if (!registry.isReadToolAvailableOnSurface(readTool.id, surfaceId)) {
            throw new Error(`Read tool "${readTool.id}" is unavailable on ${surfaceId}.`);
          }
          const params = readTool.params.parse(block.input ?? {});
          const value = await readTool.query(params, { surfaceId, signal: controller.signal });
          results.push({
            type: "tool_result",
            tool_use_id: block.id,
            content: JSON.stringify(value),
          });
        } catch (error) {
          results.push({
            type: "tool_result",
            tool_use_id: block.id,
            is_error: true,
            content: errorMessage(error),
          });
        }
        continue;
      }

      const authorization = adapter.canUseTool({
        toolName: registryId,
        params: block.input ?? {},
        context: toolContext,
      });
      if (authorization.status === "deny") {
        results.push({
          type: "tool_result",
          tool_use_id: block.id,
          is_error: true,
          content: `Action denied before execution: ${authorization.reason}. Revise the plan or explain the limitation.`,
        });
        continue;
      }
      const proposal = {
        id: registryId,
        params: authorization.params,
      };
      const execution = await executeActionProposal(
        {
          message,
          surfaceId,
          registry,
          ledger,
          emit,
          route: {
            routeClass: "single_action",
            source: "model",
            actions: [proposal],
          } satisfies SteeringRoute,
        },
        [proposal],
      );
      lastInvocationId = execution.result.recordId;
      mutated ||= execution.result.record.steps.some((step) => step.status === "succeeded");
      if (execution.held) {
        // Approval is a durable request boundary, not a tool error for the model
        // to route around. The same invocation resumes through /api/steer/resume.
        return;
      }
      const succeeded = execution.result.status === "succeeded";
      results.push({
        type: "tool_result",
        tool_use_id: block.id,
        is_error: !succeeded,
        content: succeeded
          ? JSON.stringify(
              execution.result.record.steps.at(-1)?.executionResult?.result ?? { ok: true },
            )
          : (execution.result.failure?.message ?? "Declared action execution failed."),
      });
    }
    messages.push({
      role: "user",
      content:
        response.stop_reason === "max_tokens"
          ? [
              ...results,
              {
                type: "text",
                text: "Your previous turn was truncated. Continue in smaller batches from the completed results above.",
              },
            ]
          : results,
    });
  }

  emit({
    type: "error",
    invocationId: lastInvocationId,
    recoverable: true,
    message: `Workflow stopped at the ${maxIterations}-turn safety limit. Completed actions remain visible and undoable; ask to continue any unfinished work.`,
  });
}

export function buildLoopTools(
  registry: CapabilityRegistry,
  actionSchemas: ReturnType<typeof createEcosystemAdapter>["toolSchemas"],
): Anthropic.Tool[] {
  return buildLoopToolSet(registry, actionSchemas).tools;
}

export function buildLoopToolSet(
  registry: CapabilityRegistry,
  actionSchemas: ReturnType<typeof createEcosystemAdapter>["toolSchemas"],
): { tools: Anthropic.Tool[]; registryIdByWireName: Map<string, string> } {
  const actions = Object.entries(actionSchemas).map(([registryId, schema]) => ({
    registryId,
    description: schema.description,
    input_schema: schema.inputSchema as Anthropic.Tool.InputSchema,
  }));
  const reads = registry
    .getAllReadTools()
    .filter((tool) => tool.params.jsonSchema !== undefined)
    .map((tool) => ({
      registryId: tool.id,
      description: tool.description,
      input_schema: tool.params.jsonSchema as Anthropic.Tool.InputSchema,
    }));
  const registryIdByWireName = new Map<string, string>();
  const tools = [...actions, ...reads].map(({ registryId, ...tool }) => {
    const name = wireName(registryId);
    if (!PROVIDER_TOOL_NAME_PATTERN.test(name)) {
      throw new Error(
        `Provider tool name "${name}" derived from registry capability "${registryId}" does not match ${PROVIDER_TOOL_NAME_PATTERN}.`,
      );
    }
    const existing = registryIdByWireName.get(name);
    if (existing !== undefined) {
      throw new Error(
        `Provider tool name collision: registry capabilities "${existing}" and "${registryId}" both map to "${name}".`,
      );
    }
    registryIdByWireName.set(name, registryId);
    return { name, ...tool };
  });
  return { tools, registryIdByWireName };
}

export function wireName(registryId: string): string {
  return registryId.replace(/\./g, "__");
}

export function buildLoopPrompt(
  surfaceId: string,
  facts: Record<string, unknown> | null | undefined,
  registry: CapabilityRegistry,
): string {
  const declarationGuidance = registry
    .getLiveCapabilities(surfaceId)
    .map((capability) =>
      "guidance" in capability
        ? `${capability.id}: ${capability.guidance}\nexamples: ${JSON.stringify(capability.examples)}`
        : `${capability.id}: ${capability.description}`,
    )
    .join("\n\n");
  const surfacePrompt = getLiveSurfacePromptFragment(registry, surfaceId);
  const guidance = [
    surfacePrompt ? `# LIVE SURFACE GUIDANCE\n${surfacePrompt}` : "",
    declarationGuidance,
  ]
    .filter(Boolean)
    .join("\n\n");
  return `# LIVE FACTS (authoritative; inspect first)\n${JSON.stringify({ surfaceId, facts: facts ?? {} }, null, 2)}\n\n# WORKFLOW RULES\nComplete the user's request using only the supplied registry-derived tools. Provider tool names are a reversible wire form of registry capability IDs: replace every "." with "__" (for example, "watchlist.add_company" is called as "watchlist__add_company"). The supplied tool definitions use these wire names; call them exactly. You have a generous workflow budget of ${Math.round(DEFAULT_LOOP_TIME_BUDGET_MS / 1000)} seconds and up to ${DEFAULT_LOOP_MAX_ITERATIONS} iterations. Use parallel tool calls aggressively: issue MANY tool calls per turn and process entire lists, including dozens of items, within one workflow. Do not artificially split work into small batches or ask permission between batches. Read once, then write in bulk: for example, call watchlist__list_companies once, then batch every needed add in as few turns as possible. Read before writing when identity or current state is uncertain. Clarify ONLY when genuinely required parameters are missing; when the user has already confirmed an approach in the conversation, proceed without re-asking. Every action is independently authorized by policy; a denied tool result is authoritative and must not be bypassed. When work is complete, report one consolidated summary of what was added, skipped, and failed rather than narrating each item.\n\n# DECLARATION GUIDANCE\n${guidance}`;
}

function loopBudgetMessage(timeBudgetMs: number): string {
  return `Workflow reached its ${Math.round(timeBudgetMs / 1000)}-second time budget.`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
