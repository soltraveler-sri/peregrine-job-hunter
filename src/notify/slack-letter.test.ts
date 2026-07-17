import { describe, expect, it } from "vitest";
import {
  buildApproveConfirmation,
  buildDraftReadyMessage,
  buildThreadIntroMessage,
  companySlug,
  letterFilename,
} from "./slack-letter";

describe("companySlug / letterFilename", () => {
  it("slugs a company name into a safe file name", () => {
    expect(companySlug("Stripe")).toBe("stripe");
    expect(companySlug("Ben & Jerry's")).toBe("ben-and-jerry-s");
    expect(companySlug("  Acme,  Inc.  ")).toBe("acme-inc");
    expect(letterFilename("Stripe")).toBe("cover-letter-stripe.md");
  });

  it("never yields an empty slug", () => {
    expect(companySlug("!!!")).toBe("company");
    expect(letterFilename("")).toBe("cover-letter-company.md");
  });
});

describe("buildThreadIntroMessage", () => {
  it("names the role, company, and model", () => {
    const message = buildThreadIntroMessage({
      title: "Group PM",
      companyName: "Stripe",
      modelLabel: "Sonnet 5",
    });
    expect(message.text).toContain("Group PM @ Stripe");
    expect(message.text).toContain("Sonnet 5");
  });
});

describe("buildDraftReadyMessage", () => {
  it("carries the Approve button (letter_approve, value=conversationId) and an overflow", () => {
    const message = buildDraftReadyMessage({ conversationId: "conv-9" });
    const actions = (message.blocks as Array<{ type: string; elements?: Array<Record<string, unknown>> }>).find(
      (b) => b.type === "actions",
    );
    const approve = actions?.elements?.find((e) => e.action_id === "letter_approve");
    expect(approve?.value).toBe("conv-9");
    const overflow = actions?.elements?.find((e) => e.action_id === "letter_overflow");
    expect(overflow).toBeTruthy();
  });

  it("notes truncation when the draft hit the ceiling", () => {
    expect(buildDraftReadyMessage({ conversationId: "c", truncated: true }).text).toContain(
      "length ceiling",
    );
  });
});

describe("buildApproveConfirmation", () => {
  it("links to the per-job letter page", () => {
    const message = buildApproveConfirmation({
      jobTitle: "Group PM",
      companyName: "Stripe",
      letterUrl: "https://peregrine.example/jobs/job-1/letter",
    });
    expect(JSON.stringify(message.blocks)).toContain(
      "https://peregrine.example/jobs/job-1/letter",
    );
    expect(message.text).toContain("Stripe · Group PM");
  });
});
