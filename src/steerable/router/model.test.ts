import Anthropic from "@anthropic-ai/sdk";
import type OpenAI from "openai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createServerRegistry } from "@/steerable/registry.server";

const mocks = vi.hoisted(() => ({
  tryConsume: vi.fn(),
  recordUsage: vi.fn(),
}));
vi.mock("@/llm/caps", () => ({ tryConsume: mocks.tryConsume, recordUsage: mocks.recordUsage }));

import { routeWithModel, SteeringCapExhaustedError } from "./model.server";

function context() {
  const registry = createServerRegistry();
  registry.registerSurface("intercepts");
  return { registry, surfaceId: "intercepts", facts: {} };
}

describe("Haiku intent router", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.tryConsume.mockResolvedValue({ allowed: true, used: 1, cap: 20 });
    mocks.recordUsage.mockResolvedValue(undefined);
  });

  it("uses one structured parse call, generous output budget, and validates the proposal", async () => {
    const parsed = {
      stop_reason: "end_turn",
      parsed_output: {
        routeClass: "single_action",
        actions: [
          {
            id: "tracker.create_application",
            paramsJson: JSON.stringify({ title: "PM", company: "Acme", status: "applied" }),
          },
        ],
      },
      usage: { input_tokens: 100, output_tokens: 30 },
    };
    const parse = vi.fn<(input: Record<string, unknown>) => Promise<typeof parsed>>(
      async () => parsed,
    );
    const client = { messages: { parse } } as unknown as Anthropic;
    const route = await routeWithModel("track my Acme PM application", context(), {
      client,
      models: { classifier: "haiku-test", enrichment: "sonnet-test", agent: "sonnet-test" },
    });
    expect(route).toMatchObject({ routeClass: "single_action", source: "model" });
    expect(parse).toHaveBeenCalledTimes(1);
    expect(parse.mock.calls[0][0]).toMatchObject({ model: "haiku-test", max_tokens: 16_000 });
    expect(mocks.tryConsume).toHaveBeenCalledWith("agent");
    expect(mocks.recordUsage).toHaveBeenCalledWith("agent", "haiku-test", 100, 30);
  });

  it("accepts a declared navigation step before a destination-only action", async () => {
    const parsed = {
      stop_reason: "end_turn",
      parsed_output: {
        routeClass: "action_chain",
        actions: [
          {
            id: "nav.open_surface",
            paramsJson: JSON.stringify({ surface: "watchlist" }),
          },
          {
            id: "watchlist.add_company",
            paramsJson: JSON.stringify({
              name: "Stripe",
              careersUrl: "https://stripe.com/jobs",
              tier: "A",
            }),
          },
        ],
      },
      usage: { input_tokens: 120, output_tokens: 45 },
    };
    const client = {
      messages: { parse: vi.fn(async () => parsed) },
    } as unknown as Anthropic;
    await expect(
      routeWithModel("open watchlist and add Stripe", context(), {
        client,
        models: { classifier: "haiku-test", enrichment: "sonnet-test", agent: "sonnet-test" },
      }),
    ).resolves.toMatchObject({
      routeClass: "action_chain",
      actions: [
        { id: "nav.open_surface", params: { surface: "watchlist" } },
        {
          id: "watchlist.add_company",
          params: { name: "Stripe", careersUrl: "https://stripe.com/jobs", tier: "A" },
        },
      ],
    });
  });

  it("routes through the OpenAI classifier slot without a schema-compile failure", async () => {
    // 2026-07-29 regression: every steering turn on a gpt-* classifier died
    // inside zodResponseFormat ("Zod field at `properties/actions` uses
    // `.optional()`...") before a request was ever sent. A fake client still
    // compiles the real schema, so this covers the failure the operator saw.
    const parse = vi.fn<(input: Record<string, unknown>) => Promise<unknown>>(async () => ({
      choices: [
        {
          finish_reason: "stop",
          message: {
            parsed: {
              routeClass: "single_action",
              actions: [
                {
                  id: "tracker.create_application",
                  paramsJson: JSON.stringify({ title: "PM", company: "Acme", status: "applied" }),
                },
              ],
              readTools: null,
              answer: null,
              clarification: null,
              refusal: null,
              escalationReason: null,
            },
          },
        },
      ],
      usage: { prompt_tokens: 90, completion_tokens: 20 },
    }));
    const openAiClient = { chat: { completions: { parse } } } as unknown as OpenAI;

    const route = await routeWithModel("track my Acme PM application", context(), {
      openAiClient,
      models: { classifier: "gpt-5.6-terra", enrichment: "gpt-5.6-terra", agent: "claude-test" },
    });

    expect(route).toMatchObject({ routeClass: "single_action", source: "model" });
    expect(parse).toHaveBeenCalledTimes(1);
    expect(parse.mock.calls[0][0]).toMatchObject({ model: "gpt-5.6-terra" });
    expect(mocks.recordUsage).toHaveBeenCalledWith("agent", "gpt-5.6-terra", 90, 20);
  });

  it("fails legibly without constructing or calling a model when the cap is exhausted", async () => {
    mocks.tryConsume.mockResolvedValue({ allowed: false, used: 20, cap: 20 });
    await expect(
      routeWithModel("something ambiguous", context(), {
        client: { messages: { parse: vi.fn() } } as unknown as Anthropic,
        models: { classifier: "haiku-test", enrichment: "sonnet-test", agent: "sonnet-test" },
      }),
    ).rejects.toBeInstanceOf(SteeringCapExhaustedError);
  });

  it("logs and rejects a truncated structured result instead of accepting partial actions", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const client = {
      messages: {
        parse: vi.fn(async () => ({
          stop_reason: "max_tokens",
          parsed_output: null,
          usage: { input_tokens: 100, output_tokens: 8_000 },
        })),
      },
    } as unknown as Anthropic;
    await expect(
      routeWithModel("ambiguous", context(), {
        client,
        models: { classifier: "haiku-test", enrichment: "sonnet-test", agent: "sonnet-test" },
      }),
    ).rejects.toThrow("output limit");
    expect(error).toHaveBeenCalledWith(expect.stringContaining("truncated"));
    error.mockRestore();
  });
});
