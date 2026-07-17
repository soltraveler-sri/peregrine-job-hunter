import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BASE_AUTHOR_PROMPT,
  DOC_BUDGET_TOKENS,
  LETTER_CLOSE,
  LETTER_OPEN,
  assembleContext,
  extractLetter,
  type ContextDocument,
} from "./letter-context";

const job = {
  title: "Group PM, Payments",
  companyName: "Stripe",
  companyTier: "A",
  companyStage: "public",
  companyTags: ["payments", "fintech"],
  workplaceType: "remote",
  locationEligibility: "eligible",
  compLabel: "$200k–$260k",
  descriptionText: "Own the payments reliability roadmap.",
};

afterEach(() => vi.restoreAllMocks());

describe("assembleContext", () => {
  it("orders blocks stable-prefix-first and includes instructions + job", () => {
    const { systemBlocks, warnings } = assembleContext({
      instructions: "One metric per paragraph.",
      documents: [
        { kind: "style_guide", name: "voice.md", extractedText: "Be concrete." },
        { kind: "cover_letter_example", name: "ex.md", extractedText: "Dear team…" },
        { kind: "resume", name: "resume.pdf", extractedText: "Shipped payouts." },
      ],
      job,
    });
    expect(systemBlocks[0]).toBe(BASE_AUTHOR_PROMPT);
    expect(systemBlocks[1]).toContain("One metric per paragraph.");
    const joined = systemBlocks.join("\n");
    expect(joined).toContain("STYLE GUIDE");
    expect(joined).toContain("EXEMPLAR LETTERS");
    expect(joined).toContain("RESUME & PORTFOLIO");
    expect(joined).toContain("Shipped payouts.");
    // Job block is last (still stable within a conversation, gets the cache mark).
    expect(systemBlocks[systemBlocks.length - 1]).toContain("Group PM, Payments");
    expect(systemBlocks[systemBlocks.length - 1]).toContain("Stripe");
    expect(warnings).toHaveLength(0);
  });

  it("omits absent groups and empty instructions", () => {
    const { systemBlocks } = assembleContext({
      instructions: "   ",
      documents: [],
      job,
    });
    const joined = systemBlocks.join("\n");
    expect(joined).not.toContain("CUSTOM INSTRUCTIONS");
    expect(joined).not.toContain("STYLE GUIDE");
    expect(systemBlocks).toHaveLength(2); // base + job only
  });

  it("truncates an over-budget group and fires a loud warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const huge = "x".repeat(DOC_BUDGET_TOKENS.style_guide * 4 + 5000);
    const docs: ContextDocument[] = [
      { kind: "style_guide", name: "voice.md", extractedText: huge },
    ];
    const { systemBlocks, warnings } = assembleContext({ instructions: "", documents: docs, job });
    const joined = systemBlocks.join("\n");
    expect(joined).toContain('truncated');
    expect(joined).toContain('"voice.md"');
    expect(warnings.some((w) => w.includes("voice.md"))).toBe(true);
    expect(warn).toHaveBeenCalled();
    // The kept style-guide text must respect the char budget (+ marker overhead).
    const kept = joined.length;
    expect(kept).toBeLessThan(huge.length);
  });

  it("head_tail truncation keeps the resume's opening AND closing", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const body = `HEADSTART ${"m".repeat(DOC_BUDGET_TOKENS.resume_portfolio * 4)} TAILEND`;
    const { systemBlocks } = assembleContext({
      instructions: "",
      documents: [{ kind: "resume", name: "resume.pdf", extractedText: body }],
      job,
    });
    const joined = systemBlocks.join("\n");
    expect(joined).toContain("HEADSTART");
    expect(joined).toContain("TAILEND");
  });
});

describe("extractLetter", () => {
  it("extracts the letter and leaves commentary outside", () => {
    const turn = `Here you go.\n${LETTER_OPEN}Dear Stripe team,\n\nWhen a payout fails…${LETTER_CLOSE}\nWant it warmer?`;
    const { letter, commentary } = extractLetter(turn);
    expect(letter).toBe("Dear Stripe team,\n\nWhen a payout fails…");
    expect(commentary).toContain("Here you go.");
    expect(commentary).toContain("Want it warmer?");
    expect(commentary).not.toContain("Dear Stripe team");
  });

  it("returns null with full commentary when no markers are present (fallback #5)", () => {
    const { letter, commentary } = extractLetter("I need more detail before drafting.");
    expect(letter).toBeNull();
    expect(commentary).toBe("I need more detail before drafting.");
  });

  it("uses the LAST complete pair when several are present", () => {
    const turn = `${LETTER_OPEN}first${LETTER_CLOSE} then ${LETTER_OPEN}second${LETTER_CLOSE}`;
    expect(extractLetter(turn).letter).toBe("second");
  });

  it("returns null for a lone unmatched open marker (truncated turn)", () => {
    const { letter } = extractLetter(`Drafting… ${LETTER_OPEN}Dear team, this got cut o`);
    expect(letter).toBeNull();
  });
});
