import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type OpenAI from "openai";
import { openAiStructuredCall, openAiTextCall } from "./openai";
import { openAiReasoningEffort, providerForModel } from "./model-config";

const schema = z.object({ verdict: z.string() });

function fakeClient(response: unknown): OpenAI {
  return {
    chat: {
      completions: {
        parse: vi.fn().mockResolvedValue(response),
        create: vi.fn().mockResolvedValue(response),
      },
    },
  } as unknown as OpenAI;
}

describe("providerForModel", () => {
  it("routes gpt/o-series to openai and everything else to anthropic", () => {
    expect(providerForModel("gpt-5.6-terra")).toBe("openai");
    expect(providerForModel("gpt-5.6-luna")).toBe("openai");
    expect(providerForModel("o4-mini")).toBe("openai");
    expect(providerForModel("claude-sonnet-5")).toBe("anthropic");
    expect(providerForModel("claude-haiku-4-5")).toBe("anthropic");
  });

  it("passes efforts through verbatim to reasoning_effort", () => {
    expect(openAiReasoningEffort("xhigh")).toBe("xhigh");
    expect(openAiReasoningEffort(null)).toBeNull();
  });
});

describe("openAiStructuredCall", () => {
  it("returns parsed output, usage, and sends system + reasoning effort", async () => {
    const client = fakeClient({
      choices: [{ finish_reason: "stop", message: { parsed: { verdict: "ok" } } }],
      usage: { prompt_tokens: 11, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 5, cache_write_tokens: 3 } },
    });
    const result = await openAiStructuredCall(
      {
        model: "gpt-5.6-terra",
        effort: "high",
        system: ["block one", "block two"],
        messages: [{ role: "user", content: "hello" }],
        schema,
        schemaName: "test_schema",
        maxOutputTokens: 500,
      },
      { client },
    );
    expect(result).toMatchObject({ output: { verdict: "ok" }, tokensIn: 11, tokensOut: 7, cachedTokens: 5, cacheWriteTokens: 3 });
    const call = (client.chat.completions.parse as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(call.model).toBe("gpt-5.6-terra");
    expect(call.reasoning_effort).toBe("high");
    expect(call.max_completion_tokens).toBe(500);
    expect(call.messages[0]).toEqual({ role: "system", content: "block one\n\nblock two" });
  });

  it("refuses truncated output as null and marks truncated", async () => {
    const client = fakeClient({
      choices: [{ finish_reason: "length", message: { parsed: { verdict: "partial" } } }],
      usage: { prompt_tokens: 5, completion_tokens: 500 },
    });
    const result = await openAiStructuredCall(
      {
        model: "gpt-5.6-luna",
        effort: null,
        system: ["s"],
        messages: [{ role: "user", content: "hello" }],
        schema,
        schemaName: "test_schema",
        maxOutputTokens: 500,
      },
      { client },
    );
    expect(result.output).toBeNull();
    expect(result.truncated).toBe(true);
    const call = (client.chat.completions.parse as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(call).not.toHaveProperty("reasoning_effort");
  });
});

describe("openAiTextCall", () => {
  it("returns trimmed-capable text content with usage", async () => {
    const client = fakeClient({
      choices: [{ finish_reason: "stop", message: { content: "the answer" } }],
      usage: { prompt_tokens: 3, completion_tokens: 2 },
    });
    const result = await openAiTextCall(
      {
        model: "gpt-5.6-terra",
        effort: "low",
        system: ["s"],
        messages: [{ role: "user", content: "q" }],
        maxOutputTokens: 100,
      },
      { client },
    );
    expect(result.output).toBe("the answer");
    expect(result.tokensIn).toBe(3);
  });
});
