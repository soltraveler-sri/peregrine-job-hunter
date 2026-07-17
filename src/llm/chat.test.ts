import { describe, expect, it, vi } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import type OpenAI from "openai";
import { streamChat } from "./chat";

describe("streamChat — anthropic path", () => {
  it("streams tokens, caches the last system block, and reports usage", async () => {
    const listeners: Record<string, (t: string) => void> = {};
    const fakeStream = {
      on: vi.fn((event: string, cb: (t: string) => void) => {
        listeners[event] = cb;
      }),
      finalMessage: vi.fn(async () => {
        listeners.text?.("hel");
        listeners.text?.("lo");
        return {
          stop_reason: "end_turn",
          content: [{ type: "text", text: "hello" }],
          usage: { input_tokens: 9, output_tokens: 4 },
        };
      }),
    };
    const client = { messages: { stream: vi.fn(() => fakeStream) } } as unknown as Anthropic;
    const tokens: string[] = [];
    const result = await streamChat(
      {
        model: "claude-sonnet-5",
        effort: "medium",
        system: ["stable prefix", "job context"],
        messages: [{ role: "user", content: "draft it" }],
        maxOutputTokens: 4000,
      },
      { anthropicClient: client, onToken: (t) => tokens.push(t) },
    );
    expect(result).toMatchObject({ text: "hello", tokensIn: 9, tokensOut: 4, truncated: false });
    expect(tokens).toEqual(["hel", "lo"]);
    const params = (client.messages.stream as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(params.system[0]).not.toHaveProperty("cache_control");
    expect(params.system[1]).toMatchObject({ cache_control: { type: "ephemeral" } });
    expect(params.thinking).toEqual({ type: "adaptive" });
  });
});

describe("streamChat — openai path", () => {
  it("streams deltas and captures usage from the final chunk", async () => {
    async function* chunks() {
      yield { choices: [{ delta: { content: "hi " }, finish_reason: null }] };
      yield { choices: [{ delta: { content: "there" }, finish_reason: "stop" }] };
      yield { choices: [], usage: { prompt_tokens: 12, completion_tokens: 3 } };
    }
    const client = {
      chat: { completions: { create: vi.fn(async () => chunks()) } },
    } as unknown as OpenAI;
    const tokens: string[] = [];
    const result = await streamChat(
      {
        model: "gpt-5.6-terra",
        effort: "high",
        system: ["a", "b"],
        messages: [{ role: "user", content: "draft it" }],
        maxOutputTokens: 4000,
      },
      { openAiClient: client, onToken: (t) => tokens.push(t) },
    );
    expect(result).toMatchObject({ text: "hi there", tokensIn: 12, tokensOut: 3, truncated: false });
    expect(tokens).toEqual(["hi ", "there"]);
    const params = (client.chat.completions.create as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(params.reasoning_effort).toBe("high");
    expect(params.messages[0]).toEqual({ role: "system", content: "a\n\nb" });
    expect(params.stream_options).toEqual({ include_usage: true });
  });

  it("marks truncation on finish_reason length", async () => {
    async function* chunks() {
      yield { choices: [{ delta: { content: "partial" }, finish_reason: "length" }] };
      yield { choices: [], usage: { prompt_tokens: 5, completion_tokens: 9 } };
    }
    const client = {
      chat: { completions: { create: vi.fn(async () => chunks()) } },
    } as unknown as OpenAI;
    const result = await streamChat(
      {
        model: "gpt-5.6-luna",
        effort: null,
        system: ["s"],
        messages: [{ role: "user", content: "q" }],
        maxOutputTokens: 10,
      },
      { openAiClient: client },
    );
    expect(result.truncated).toBe(true);
  });
});
