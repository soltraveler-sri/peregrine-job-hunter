import Anthropic from "@anthropic-ai/sdk";
import type OpenAI from "openai";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import { requireEnv } from "@/env";
import { getLlmModels } from "@/core/settings";
import {
  effortConfig,
  MODEL_CALL_TIMEOUT_MS,
  providerForModel,
  resolveLlmConfig,
} from "@/llm/model-config";
import { claudeCliJsonCall, renderTranscript, runClaudeCli } from "@/llm/claude-cli";
import { openAiStructuredCall, openAiTextCall } from "@/llm/openai";
import { recordUsage, tryConsume } from "@/llm/caps";
import { getLiveSurfacePromptFragment } from "@/steerable/surface-prompt";
import { STEERING_ROUTE_CLASSES, type RouterContext, type SteeringRoute } from "./types";

export class SteeringCapExhaustedError extends Error {
  constructor(
    readonly used: number,
    readonly cap: number,
  ) {
    super(`Steering model cap exhausted (${used}/${cap} calls used this week).`);
    this.name = "SteeringCapExhaustedError";
  }
}

// Params travel as a JSON-encoded STRING, not a typed object. Two verified
// constraints force this (2026-07-11 live smoke): z.json() is self-referencing
// and the API rejects circular schema definitions, and zodOutputFormat
// compiles z.record(...) to `properties: {}, additionalProperties: false` —
// an object grammar that admits no keys, silently forcing params to {}.
// The registry's strict per-action schemas remain authoritative: paramsJson
// is JSON.parsed and validated against them before anything executes.
const routedActionSchema = z.object({ id: z.string().min(1), paramsJson: z.string() }).strict();
const routedReadToolSchema = z
  .object({ id: z.string().min(1), paramsJson: z.string() })
  .strict();
// Unused slots are `.nullable()`, never `.optional()`. OpenAI structured
// outputs require every property to appear in `required` (see
// https://platform.openai.com/docs/guides/structured-outputs#all-fields-must-be-required),
// and zodResponseFormat throws at schema-compile time — before any request is
// sent — on an optional field, which is what stopped steering mid-run on the
// gpt-* classifier slot (2026-07-29). `null` carries the same "not used here"
// meaning on both providers; validateProposal treats null and undefined alike.
export const modelRouteSchema = z
  .object({
    routeClass: z.enum(STEERING_ROUTE_CLASSES),
    actions: z.array(routedActionSchema).max(24).nullable(),
    readTools: z.array(routedReadToolSchema).max(8).nullable(),
    answer: z.string().nullable(),
    clarification: z.string().nullable(),
    refusal: z.string().nullable(),
    escalationReason: z.string().nullable(),
  })
  .strict();

// Relaxed on the way in: the wire schema requires every key, but in-process
// callers (tests, the deterministic router) may omit the slots they don't use.
type WireRouteOutput = z.infer<typeof modelRouteSchema>;
export type ModelRouteOutput = Pick<WireRouteOutput, "routeClass"> &
  Partial<Omit<WireRouteOutput, "routeClass">>;

export async function routeWithModel(
  utterance: string,
  ctx: RouterContext,
  options: {
    client?: Anthropic;
    /**
     * Injectable OpenAI client. Provider choice is derived from the model name
     * alone — it used to be `!options.client && providerForModel(...)`, which
     * made the OpenAI branch unreachable from tests (injecting any client
     * forced the Anthropic path), so the branch shipped uncovered and its
     * schema-compile failure only surfaced at run time.
     */
    openAiClient?: OpenAI;
    models?: Awaited<ReturnType<typeof getLlmModels>>;
  } = {},
): Promise<SteeringRoute> {
  const consume = await tryConsume("agent");
  if (!consume.allowed) throw new SteeringCapExhaustedError(consume.used, consume.cap);

  const models = options.models ?? (await getLlmModels());
  const provider = providerForModel(models.classifier);
  const useOpenAi = provider === "openai";
  const client = provider !== "anthropic"
    ? null
    : (options.client ??
      new Anthropic({
        apiKey: requireEnv("ANTHROPIC_API_KEY"),
        timeout: 60_000,
        maxRetries: 1,
      }));

  // One retry with the validation error fed back (same idiom as the
  // classifier): a proposal that names a declared action but slips on exact
  // param keys is usually fixed by showing the model what failed.
  let feedback: string | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    // Retry WITHOUT history: contaminated context is the dominant cause of a
    // proposal that fails validation (e.g. re-proposing an earlier turn's
    // denied action for a pure read question — 2026-07-11 browser E2E). The
    // prompt-level "route only the final message" contract is not reliable on
    // its own, so the retry deterministically isolates the final utterance.
    const includeHistory = attempt === 0;
    const routerMessages: Array<{ role: "user" | "assistant"; content: string }> = [
      ...(includeHistory
        ? (ctx.history ?? []).slice(-12).map((message) => ({
            role: message.role,
            content: message.content,
          }))
        : []),
      { role: "user" as const, content: utterance },
      ...(feedback
        ? [
            {
              role: "user" as const,
              content: `Your previous routing proposal failed validation against the declared registry schemas:\n${feedback}\nConversation history has been removed: route ONLY the message above, on its own terms. If it is a question about current state, the route is answer. Use EXACTLY the property names from each action's input_schema.`,
            },
          ]
        : []),
    ];

    let parsedOutput: z.infer<typeof modelRouteSchema>;
    if (provider === "claude-cli") {
      // A ClaudeCliError (not installed, not logged in, rate-limited) carries
      // a user-facing message and propagates: the steer route reports it and
      // no action runs.
      const { output, reason, call } = await claudeCliJsonCall({
        system: buildRouterPrompt(ctx),
        user: renderTranscript(routerMessages),
        model: models.classifier,
        effort: resolveLlmConfig().classifier.effort,
        schema: modelRouteSchema,
        timeoutMs: MODEL_CALL_TIMEOUT_MS,
      });
      await recordUsage("agent", models.classifier, call.tokensIn, call.tokensOut);
      if (!output) {
        // JSON asked for in the prompt can miss the schema; that takes the
        // same one retry, with the reason fed back, as a failed proposal.
        if (attempt === 1) {
          throw new Error(
            `The intent router returned no validated output (${reason}); no action was executed.`,
          );
        }
        feedback = `The reply was not a JSON object matching the routing schema: ${reason}`;
        console.error("steering intent router reply failed the schema; retrying once", reason);
        continue;
      }
      parsedOutput = output;
    } else if (useOpenAi) {
      const call = await openAiStructuredCall(
        {
          model: models.classifier,
          effort: resolveLlmConfig().classifier.effort,
          system: [buildRouterPrompt(ctx)],
          messages: routerMessages,
          schema: modelRouteSchema,
          schemaName: "steering_route",
          maxOutputTokens: 16_000,
        },
        options.openAiClient ? { client: options.openAiClient } : undefined,
      );
      if (call.truncated) {
        throw new Error("The intent router hit its output limit; no action was executed.");
      }
      await recordUsage("agent", models.classifier, call.tokensIn, call.tokensOut);
      if (!call.output) {
        throw new Error(
          "The intent router returned no validated output; no action was executed.",
        );
      }
      parsedOutput = call.output;
    } else {
      const response = await client!.messages.parse({
      model: models.classifier,
        // Sonnet-tier classifier runs adaptive thinking, which shares this
        // budget — drastic headroom per the repo LLM policy.
        max_tokens: 16_000,
        system: buildRouterPrompt(ctx),
        messages: routerMessages,
        output_config: {
          ...effortConfig(resolveLlmConfig().classifier),
          format: zodOutputFormat(modelRouteSchema),
        },
      });
      if (response.stop_reason === "max_tokens") {
        console.error(
          "steering intent router truncated at 16000 max_tokens — refusing partial output",
        );
        throw new Error("The intent router hit its output limit; no action was executed.");
      }
      await recordUsage(
        "agent",
        models.classifier,
        response.usage.input_tokens,
        response.usage.output_tokens,
      );
      if (!response.parsed_output) {
        throw new Error(
          "The intent router returned no validated output; no action was executed.",
        );
      }
      parsedOutput = response.parsed_output;
    }
    try {
      return validateProposal(parsedOutput, ctx);
    } catch (error) {
      if (attempt === 1) throw error;
      feedback = error instanceof Error ? error.message.slice(0, 2_000) : "validation failed";
      console.error(
        "steering intent router proposal failed validation; retrying once",
        feedback,
      );
    }
  }
  throw new Error("The intent router could not produce a valid route; no action was executed.");
}

export function buildRouterPrompt(ctx: RouterContext): string {
  const surfacePrompt = getLiveSurfacePromptFragment(ctx.registry, ctx.surfaceId);
  const factsBlock = `${JSON.stringify(
    { surfaceId: ctx.surfaceId, facts: ctx.facts ?? {} },
    null,
    2,
  )}${surfacePrompt ? `\n\n# LIVE SURFACE GUIDANCE\n${surfacePrompt}` : ""}`;
  const actionBlocks = ctx.registry
    .getAllActions()
    .map((action) =>
      [
        `## ACTION ${action.id}`,
        `title: ${action.title}`,
        `description: ${action.description}`,
        `guidance: ${action.guidance}`,
        `examples: ${JSON.stringify(action.examples)}`,
        `input_schema: ${JSON.stringify(action.params.jsonSchema ?? {})}`,
      ].join("\n"),
    );
  const readBlocks = ctx.registry
    .getAllReadTools()
    .map((tool) =>
      [
        `## READ TOOL ${tool.id}`,
        `title: ${tool.title}`,
        `description: ${tool.description}`,
        `guidance: ${tool.guidance}`,
        `examples: ${JSON.stringify(tool.examples)}`,
        `input_schema: ${JSON.stringify(tool.params.jsonSchema ?? {})}`,
      ].join("\n"),
    );
  return `# LIVE FACTS (authoritative; read before guidance)\n${factsBlock}\n\n# ROUTING CONTRACT\nClassify into exactly one of: ${STEERING_ROUTE_CLASSES.join(", ")}.\n- answer: facts and/or read tools are sufficient. Never propose actions.\n- single_action: exactly one fully specified declared action.\n- action_chain: 2–5 fully specified declared actions. Natural-language phrasing is never a reason to escalate.\n- workflow_loop: genuinely iterative work, more than five actions, or a large/messy job dump that needs parsing and observation.\n- clarification: required parameters or referents are missing.\n- refusal: the request is outside declared authority or unsafe.\nModel output is only an untrusted proposal; never invent IDs or params. A job dump with at most five extractable tracked applications MUST be action_chain, not workflow_loop.\nA cross-surface action_chain MUST include nav.open_surface with the destination's declared surface ID before any action declared only on that destination. Never infer a surface from a URL. This applies to EVERY destination-scoped action (example: "run a poll now" from a non-watchlist surface routes as action_chain [nav.open_surface{surface:"watchlist"}, poll.trigger_run{}], never as a refusal).\nRoute ONLY the final user message. Earlier turns are context for resolving referents, never a source of intent: if an earlier turn's proposal failed, was declined, refused, or stopped, do NOT re-propose it unless the final message explicitly asks again. A question about current state is ALWAYS answer, even when the previous turn requested an action. When the final message confirms, continues, or refers to processing a list or batch from earlier context and MORE THAN FIVE items remain, route workflow_loop—never single_action or a truncated chain. A confirmation such as "yes, proceed" inherits the batch scope it confirms; history supplies that referent without becoming a separate source of intent.\nFor every proposed action or read tool, put its parameters in "paramsJson" as a JSON-encoded object string using EXACTLY the property names from that declaration's input_schema (example: {"id":"tracker.create_application","paramsJson":"{\\"title\\":\\"Senior PM\\",\\"company\\":\\"Stripe\\",\\"status\\":\\"applied\\"}"}).\nEvery output field is required: set the ones this route does not use to null (an "answer" route sends actions: null, and so on). Never omit a field.\n\n# DECLARATIONS\n${[...actionBlocks, ...readBlocks].join("\n\n")}`;
}

export function validateProposal(output: ModelRouteOutput, ctx: RouterContext): SteeringRoute {
  const parseParamsJson = (raw: string, subject: string): unknown => {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("not a JSON object");
      }
      return parsed;
    } catch (error) {
      throw new Error(
        `Router proposal for "${subject}" carried invalid paramsJson (${error instanceof Error ? error.message : "parse failure"}).`,
      );
    }
  };
  let plannedSurfaceId = ctx.surfaceId;
  const actions = (output.actions ?? []).map((proposal) => {
    const action = ctx.registry.getAction(proposal.id);
    if (!action) throw new Error(`Router proposed unknown action "${proposal.id}".`);
    const params = ctx.registry.validateActionParams(
      action,
      parseParamsJson(proposal.paramsJson, action.id),
    );
    const available =
      plannedSurfaceId === ctx.surfaceId
        ? ctx.registry.isActionAvailableOnSurface(action.id, plannedSurfaceId)
        : ctx.registry.isCapabilityOnSurface(action.id, plannedSurfaceId) &&
          action.preconditions.every(
            (token) =>
              token === `surface:${plannedSurfaceId}` ||
              ctx.registry.isPreconditionSatisfied(token),
          );
    if (!available) {
      throw new Error(
        `Router proposed unavailable action "${action.id}" on planned surface ${plannedSurfaceId}.`,
      );
    }
    if (action.id === "nav.open_surface") {
      const targetSurfaceId = (params as { surface?: unknown }).surface;
      if (typeof targetSurfaceId !== "string" || !ctx.registry.getSurface(targetSurfaceId)) {
        throw new Error("nav.open_surface must use a declared surface ID.");
      }
      plannedSurfaceId = targetSurfaceId;
    }
    return { id: action.id, params };
  });
  const readTools = (output.readTools ?? []).map((proposal) => {
    const tool = ctx.registry.getReadTool(proposal.id);
    if (!tool) throw new Error(`Router proposed unknown read tool "${proposal.id}".`);
    if (!ctx.registry.isReadToolAvailableOnSurface(tool.id, ctx.surfaceId)) {
      throw new Error(
        `Router proposed unavailable read tool "${tool.id}" on ${ctx.surfaceId}.`,
      );
    }
    return {
      id: tool.id,
      params: tool.params.parse(parseParamsJson(proposal.paramsJson, tool.id)),
    };
  });

  let routeClass = output.routeClass;
  if (actions.length > 0 && actions.length <= 5 && routeClass === "workflow_loop") {
    routeClass = actions.length === 1 ? "single_action" : "action_chain";
  }
  if (routeClass === "single_action" && actions.length !== 1) {
    return clarification("I’m missing the parameters needed for that action.");
  }
  if (routeClass === "action_chain" && (actions.length < 2 || actions.length > 5)) {
    routeClass = actions.length > 5 ? "workflow_loop" : "clarification";
  }
  if (routeClass === "answer" && actions.length > 0) {
    throw new Error("Router answer proposals may not contain actions.");
  }
  return {
    routeClass,
    source: "model",
    // `!= null` on purpose: an unused slot arrives as null from the model and
    // as undefined from in-process callers; neither belongs on the route.
    ...(output.answer != null ? { answer: output.answer } : {}),
    ...(output.clarification != null ? { clarification: output.clarification } : {}),
    ...(output.refusal != null ? { refusal: output.refusal } : {}),
    ...(output.escalationReason != null
      ? { escalationReason: output.escalationReason }
      : {}),
    ...(actions.length ? { actions } : {}),
    ...(readTools.length ? { readTools } : {}),
  };
}

function clarification(message: string): SteeringRoute {
  return { routeClass: "clarification", source: "model", clarification: message };
}

/**
 * Turns read-tool output into a natural-language answer to the user's actual
 * question (2026-07-11 browser E2E: the answer path was echoing raw JSON and
 * never answering "how many"). Best-effort: any failure — cap exhaustion,
 * provider error, truncation — falls back to the caller's structured dump,
 * because a verbose-but-honest answer beats a failed one.
 */
export async function synthesizeAnswer(
  question: string,
  results: Array<{ tool: string; result: unknown }>,
  options: {
    client?: Anthropic;
    openAiClient?: OpenAI;
    models?: Awaited<ReturnType<typeof getLlmModels>>;
    facts?: Record<string, unknown>;
  } = {},
): Promise<string | null> {
  try {
    const consume = await tryConsume("agent");
    if (!consume.allowed) return null;
    const models = options.models ?? (await getLlmModels());
    const factsBlock =
      options.facts && Object.keys(options.facts).length > 0
        ? `Authoritative surface facts (use these for totals and counts):\n${JSON.stringify(options.facts).slice(0, 6_000)}\n\n`
        : "";
    const synthesisSystem =
      "Answer the user's question directly and concisely using ONLY the provided facts and tool results. Lead with the number or fact asked for. Tool results are bounded pages that may be truncated — never present a page's row count as a total; totals come from the surface facts. Never invent data; if neither source can answer the question, say what is missing.";
    const synthesisUser = `Question: ${question}\n\n${factsBlock}Tool results (bounded pages):\n${results
      .map((entry) => `## ${entry.tool}\n${JSON.stringify(entry.result).slice(0, 12_000)}`)
      .join("\n\n")}`;

    // Provider from the model name alone, matching routeWithModel: an injected
    // client selects the transport, never the branch.
    const provider = providerForModel(models.classifier);
    if (provider === "claude-cli") {
      const call = await runClaudeCli({
        system: synthesisSystem,
        user: synthesisUser,
        model: models.classifier,
        effort: resolveLlmConfig().classifier.effort,
        timeoutMs: 60_000,
      });
      await recordUsage("agent", models.classifier, call.tokensIn, call.tokensOut);
      const text = call.text.trim();
      return text.length > 0 ? text : null;
    }
    if (provider === "openai") {
      const call = await openAiTextCall(
        {
          model: models.classifier,
          effort: resolveLlmConfig().classifier.effort,
          system: [synthesisSystem],
          messages: [{ role: "user", content: synthesisUser }],
          maxOutputTokens: 8_000,
        },
        { timeoutMs: 30_000, ...(options.openAiClient ? { client: options.openAiClient } : {}) },
      );
      await recordUsage("agent", models.classifier, call.tokensIn, call.tokensOut);
      if (call.truncated) {
        console.error("steering answer synthesis truncated at 8000 max tokens — using raw fallback");
        return null;
      }
      const text = call.output?.trim() ?? "";
      return text.length > 0 ? text : null;
    }

    const client =
      options.client ??
      new Anthropic({ apiKey: requireEnv("ANTHROPIC_API_KEY"), timeout: 30_000, maxRetries: 1 });
    const effort = effortConfig(resolveLlmConfig().classifier);
    const response = await client.messages.create({
      model: models.classifier,
      max_tokens: 8_000,
      ...(effort.effort ? { output_config: effort } : {}),
      system: synthesisSystem,
      messages: [{ role: "user", content: synthesisUser }],
    });
    await recordUsage(
      "agent",
      models.classifier,
      response.usage.input_tokens,
      response.usage.output_tokens,
    );
    if (response.stop_reason === "max_tokens") {
      console.error("steering answer synthesis truncated at 8000 max_tokens — using raw fallback");
      return null;
    }
    const text = response.content
      .filter((block): block is Anthropic.TextBlock => block.type === "text")
      .map((block) => block.text)
      .join("")
      .trim();
    return text.length > 0 ? text : null;
  } catch (error) {
    console.error("steering answer synthesis failed — using raw fallback", error);
    return null;
  }
}
