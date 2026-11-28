import { beforeEach, describe, expect, it, vi } from "vitest";
import { createServerRegistry } from "@/steerable/registry.server";

/** The intent router and answer synthesis on the claude-cli provider, CLI mocked. */

const mocks = vi.hoisted(() => ({
  tryConsume: vi.fn(),
  recordUsage: vi.fn(),
  claudeCliJsonCall: vi.fn(),
  runClaudeCli: vi.fn(),
}));
vi.mock("@/llm/caps", () => ({ tryConsume: mocks.tryConsume, recordUsage: mocks.recordUsage }));
vi.mock("@/llm/claude-cli", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/llm/claude-cli")>()),
  claudeCliJsonCall: mocks.claudeCliJsonCall,
  runClaudeCli: mocks.runClaudeCli,
}));
vi.mock("@/env", () => ({
  requireEnv: () => {
    throw new Error("no API key should be needed on the claude-cli provider");
  },
}));

import { ClaudeCliError } from "@/llm/claude-cli";
import { routeWithModel, synthesizeAnswer } from "./model.server";

const models = {
  classifier: "claude-cli:haiku",
  enrichment: "claude-cli:sonnet",
  agent: "claude-sonnet-5-5",
};
const call = { text: "", tokensIn: 3, tokensOut: 4 };

function context() {
  const registry = createServerRegistry();
  registry.registerSurface("intercepts");
  return {
    registry,
    surfaceId: "intercepts",
    facts: {},
    history: [
      { role: "user" as const, content: "earlier question" },
      { role: "assistant" as const, content: "earlier answer" },
    ],
  };
}

const answerRoute = {
  routeClass: "answer",
  actions: null,
  readTools: null,
  answer: "Two.",
  clarification: null,
  refusal: null,
  escalationReason: null,
};

describe("router on claude-cli", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.tryConsume.mockResolvedValue({ allowed: true, used: 1, cap: 20 });
    mocks.recordUsage.mockResolvedValue(undefined);
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("routes through one JSON call with the conversation rendered into the prompt", async () => {
    mocks.claudeCliJsonCall.mockResolvedValue({ output: answerRoute, reason: null, call });
    const route = await routeWithModel("how many?", context(), { models });
    expect(route).toMatchObject({ routeClass: "answer", source: "model", answer: "Two." });
    const request = mocks.claudeCliJsonCall.mock.calls[0][0];
    expect(request.model).toBe("claude-cli:haiku");
    expect(request.user).toContain("earlier answer");
    expect(request.user.trim().endsWith("how many?")).toBe(true);
    expect(mocks.recordUsage).toHaveBeenCalledWith("agent", "claude-cli:haiku", 3, 4);
  });

  it("retries once, without history, when the reply misses the schema", async () => {
    mocks.claudeCliJsonCall
      .mockResolvedValueOnce({ output: null, reason: "routeClass: invalid", call })
      .mockResolvedValueOnce({ output: answerRoute, reason: null, call });
    const route = await routeWithModel("how many?", context(), { models });
    expect(route.routeClass).toBe("answer");
    const retry = mocks.claudeCliJsonCall.mock.calls[1][0];
    expect(retry.user).not.toContain("earlier answer");
    expect(retry.user).toContain("routeClass: invalid");
  });

  it("surfaces an unavailable CLI as a clear error and runs nothing", async () => {
    mocks.claudeCliJsonCall.mockRejectedValue(new ClaudeCliError("not_logged_in"));
    await expect(routeWithModel("how many?", context(), { models })).rejects.toThrow(
      /not logged in/,
    );
  });

  it("synthesizes an answer with a text call, and falls back to null on failure", async () => {
    mocks.runClaudeCli.mockResolvedValueOnce({ ...call, text: " Two jobs. " });
    await expect(
      synthesizeAnswer("how many?", [{ tool: "t", result: [] }], { models }),
    ).resolves.toBe("Two jobs.");
    expect(mocks.runClaudeCli.mock.calls[0][0]).toMatchObject({ model: "claude-cli:haiku" });
    mocks.runClaudeCli.mockRejectedValueOnce(new ClaudeCliError("rate_limited"));
    await expect(
      synthesizeAnswer("how many?", [{ tool: "t", result: [] }], { models }),
    ).resolves.toBeNull();
  });
});
