import { describe, expect, it, vi } from "vitest";
import { planWorkspaceApprove, reassembleDiscardsWorkspace } from "./letter-approve";
import { extractLetter } from "./letter-context";
import type { streamChat } from "@/llm/chat";

/**
 * Precedence contract for Approve & attach (§3.4) plus a mock-provider
 * integration of the pure chat→draft→approve chain the route performs. DB glue
 * is exercised separately; here we pin the honest-overwrite semantics without a
 * database.
 */

describe("planWorkspaceApprove — precedence (§3.4)", () => {
  it("stamps workspace provenance and clears the assembled config", () => {
    const now = new Date("2026-07-17T00:00:00Z");
    const plan = planWorkspaceApprove({
      content: "Dear Stripe team, …",
      conversationId: "conv-1",
      priorSource: "assembled",
      now,
    });
    expect(plan.values).toEqual({
      content: "Dear Stripe team, …",
      source: "workspace",
      conversationId: "conv-1",
      approvedAt: now,
      assembledFrom: null,
    });
  });

  it("reports replacedAssembled ONLY when it displaced a block-assembled draft", () => {
    expect(planWorkspaceApprove({ content: "x", conversationId: "c" }).replacedAssembled).toBe(
      false,
    );
    expect(
      planWorkspaceApprove({ content: "x", conversationId: "c", priorSource: "assembled" })
        .replacedAssembled,
    ).toBe(true);
    expect(
      planWorkspaceApprove({ content: "x", conversationId: "c", priorSource: "workspace" })
        .replacedAssembled,
    ).toBe(false);
  });
});

describe("reassembleDiscardsWorkspace — guard", () => {
  it("warns only over an approved workspace draft", () => {
    expect(reassembleDiscardsWorkspace("workspace")).toBe(true);
    expect(reassembleDiscardsWorkspace("assembled")).toBe(false);
    expect(reassembleDiscardsWorkspace(null)).toBe(false);
  });
});

describe("chat → draft → approve (mock provider)", () => {
  it("extracts the streamed letter and attaches it with workspace provenance", async () => {
    // Mock the provider exactly as the route consumes it.
    const chat: typeof streamChat = vi.fn(async (request, options) => {
      const text = `Drafted — 240 words.\n⟦LETTER⟧Dear Stripe team,\n\nWhen a payout fails at 2am…⟦/LETTER⟧`;
      options?.onToken?.(text);
      expect(request.model).toBe("claude-sonnet-5");
      return { text, tokensIn: 1200, tokensOut: 260, truncated: false };
    });

    const result = await chat(
      {
        model: "claude-sonnet-5",
        effort: "medium",
        system: ["base"],
        messages: [{ role: "user", content: "draft it" }],
        maxOutputTokens: 4096,
      },
      {},
    );

    const { letter, commentary } = extractLetter(result.text);
    expect(letter).toBe("Dear Stripe team,\n\nWhen a payout fails at 2am…");
    expect(commentary).toContain("Drafted — 240 words.");
    const producedDraft = letter !== null;
    expect(producedDraft).toBe(true);

    // What approve would then persist into the per-job slot.
    const plan = planWorkspaceApprove({
      content: letter!,
      conversationId: "conv-42",
      priorSource: "assembled",
    });
    expect(plan.values.source).toBe("workspace");
    expect(plan.values.content).toContain("payout fails at 2am");
    expect(plan.values.assembledFrom).toBeNull();
    expect(plan.replacedAssembled).toBe(true);
  });
});
