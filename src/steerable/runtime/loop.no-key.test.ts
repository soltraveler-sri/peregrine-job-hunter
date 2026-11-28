import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The multi-step loop without an Anthropic API key, or with the agent slot
 * set to a provider the loop cannot use: a clear message, no exception, no
 * model call.
 */

const env = vi.hoisted(() => ({ ANTHROPIC_API_KEY: undefined as string | undefined }));
vi.mock("@/env", () => ({
  getEnv: () => env,
  requireEnv: () => {
    throw new Error("requireEnv must not be reached");
  },
}));
vi.mock("@/llm/caps", () => ({ recordUsage: vi.fn(async () => undefined) }));

import { loopUnavailableMessage, runWorkflowLoop } from "./loop.server";

const models = (agent: string) => ({
  agent,
  enrichment: "claude-cli:sonnet",
  classifier: "claude-cli:haiku",
});

describe("multi-step steering availability", () => {
  beforeEach(() => {
    env.ANTHROPIC_API_KEY = undefined;
  });

  it("explains that the loop needs ANTHROPIC_API_KEY when it is missing", async () => {
    const events: Array<{ type: string; message?: string }> = [];
    await runWorkflowLoop({
      message: "process all of these",
      history: [],
      surfaceId: "watchlist",
      registry: {} as never,
      ledger: {} as never,
      emit: (event) => events.push(event as { type: string; message?: string }),
      models: models("claude-sonnet-5-5"),
    });
    expect(events).toEqual([
      {
        type: "error",
        message:
          "Multi-step steering needs ANTHROPIC_API_KEY; single-step requests still work, and your Claude Code can drive Peregrine via the repo's skills.",
      },
    ]);
  });

  it("is available with an Anthropic model and a key", () => {
    env.ANTHROPIC_API_KEY = "test-only";
    expect(loopUnavailableMessage("claude-sonnet-5-5")).toBeNull();
  });

  it("refuses claude-cli and OpenAI agent models with the same guidance, key or not", () => {
    env.ANTHROPIC_API_KEY = "test-only";
    for (const model of ["claude-cli:sonnet", "gpt-6-luna"]) {
      const message = loopUnavailableMessage(model);
      expect(message).toContain(`LLM_AGENT_MODEL is "${model}"`);
      expect(message).toContain("single-step requests still work");
    }
  });
});
