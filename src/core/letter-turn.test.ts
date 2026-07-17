import { describe, expect, it, vi } from "vitest";
import { runLetterTurn, type LetterTurnDeps } from "./letter-turn";
import type { LetterMessageRecord } from "@/db/schema";

/**
 * Shared-turn logic (closure #1) exercised with a mock chat and no database.
 * These pin the exact ordering and side effects both the web NDJSON route and
 * the Slack handler rely on: cap-gate → append user → chat → extract → append
 * assistant → update draft → account.
 */

function baseDeps(overrides: Partial<LetterTurnDeps> = {}): {
  deps: LetterTurnDeps;
  calls: {
    append: ReturnType<typeof vi.fn>;
    updateDraft: ReturnType<typeof vi.fn>;
    record: ReturnType<typeof vi.fn>;
    chat: ReturnType<typeof vi.fn>;
  };
} {
  const append = vi.fn(
    async (input: { role: string }) => ({ id: `msg-${input.role}` }) as LetterMessageRecord,
  );
  const updateDraft = vi.fn(async () => {});
  const record = vi.fn(async () => {});
  const chat = vi.fn(async (_req: unknown, options?: { onToken?: (t: string) => void }) => {
    const text = "Drafted — 240 words.\n⟦LETTER⟧Dear Stripe team, …⟦/LETTER⟧";
    options?.onToken?.(text);
    return { text, tokensIn: 1200, tokensOut: 260, truncated: false };
  });
  const deps: LetterTurnDeps = {
    consume: async () => ({ allowed: true, used: 1, cap: 100 }),
    loadContext: async () =>
      ({ model: "claude-sonnet-5", systemBlocks: ["base"], warnings: [], jobTitle: "PM", companyName: "Stripe" }) as never,
    appendMessage: append as unknown as LetterTurnDeps["appendMessage"],
    listMessages: (async () => [{ role: "user", content: "draft it" }]) as unknown as LetterTurnDeps["listMessages"],
    chat: chat as unknown as LetterTurnDeps["chat"],
    updateCurrentDraft: updateDraft as unknown as LetterTurnDeps["updateCurrentDraft"],
    record: record as unknown as LetterTurnDeps["record"],
    ...overrides,
  };
  return { deps, calls: { append, updateDraft, record, chat } };
}

describe("runLetterTurn", () => {
  it("runs a full turn: appends user+assistant, updates the draft, accounts tokens", async () => {
    const { deps, calls } = baseDeps();
    const tokens: string[] = [];
    const drafts: string[] = [];

    const result = await runLetterTurn({
      conversationId: "conv-1",
      text: "draft it",
      source: "web",
      onToken: (t) => tokens.push(t),
      onDraft: (d) => drafts.push(d),
      deps,
    });

    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.producedDraft).toBe(true);
    expect(result.letter).toBe("Dear Stripe team, …");
    expect(result.commentary).toContain("Drafted — 240 words.");
    expect(result.assistantMessageId).toBe("msg-assistant");

    // User then assistant, both persisted; draft updated with the extracted letter.
    expect(calls.append).toHaveBeenCalledTimes(2);
    expect(calls.append.mock.calls[0][0]).toMatchObject({ role: "user", source: "web" });
    expect(calls.append.mock.calls[1][0]).toMatchObject({ role: "assistant", source: "web", producedDraft: true });
    expect(calls.updateDraft).toHaveBeenCalledWith("conv-1", "Dear Stripe team, …", "msg-assistant");
    expect(calls.record).toHaveBeenCalledWith("agent", "claude-sonnet-5", 1200, 260);
    expect(tokens.join("")).toContain("⟦LETTER⟧");
    expect(drafts).toEqual(["Dear Stripe team, …"]);
  });

  it("stamps source='slack' on both turns when driven from Slack", async () => {
    const { deps, calls } = baseDeps();
    await runLetterTurn({ conversationId: "c", text: "warmer please", source: "slack", deps });
    expect(calls.append.mock.calls[0][0]).toMatchObject({ role: "user", source: "slack" });
    expect(calls.append.mock.calls[1][0]).toMatchObject({ role: "assistant", source: "slack" });
  });

  it("short-circuits when the cap is exhausted — no chat, no persistence", async () => {
    const { deps, calls } = baseDeps({
      consume: async () => ({ allowed: false, used: 100, cap: 100 }),
    });
    const result = await runLetterTurn({ conversationId: "c", text: "x", source: "web", deps });
    expect(result).toEqual({ status: "capped", used: 100, cap: 100 });
    expect(calls.chat).not.toHaveBeenCalled();
    expect(calls.append).not.toHaveBeenCalled();
  });

  it("returns no_context and does not call the model when context is missing", async () => {
    const { deps, calls } = baseDeps({ loadContext: async () => null });
    const result = await runLetterTurn({ conversationId: "c", text: "x", source: "web", deps });
    expect(result).toEqual({ status: "no_context" });
    expect(calls.chat).not.toHaveBeenCalled();
  });

  it("does not update the draft when the turn produces no letter markers", async () => {
    const { deps, calls } = baseDeps({
      chat: (async () => ({ text: "Here are some options to consider.", tokensIn: 5, tokensOut: 9, truncated: false })) as unknown as LetterTurnDeps["chat"],
    });
    const result = await runLetterTurn({ conversationId: "c", text: "ideas?", source: "web", deps });
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.producedDraft).toBe(false);
    expect(result.letter).toBeNull();
    expect(calls.updateDraft).not.toHaveBeenCalled();
    // Still accounts the call's tokens.
    expect(calls.record).toHaveBeenCalledWith("agent", "claude-sonnet-5", 5, 9);
  });
});
