import { describe, expect, it } from "vitest";
import { planInstantSend } from "./slack";
import { buildInstantAlertBlocks, type InstantAlertInput } from "./blocks";

/**
 * Send-path selection for bot and webhook transports. Pure, no DB/network.
 */

function alertInput(): InstantAlertInput {
  return {
    job: {
      id: "job-1",
      title: "Group PM, Payments",
      applyUrl: "https://example.com/apply",
      source: "ashby",
      workplaceType: "remote",
      locationEligibility: "eligible",
      firstSeenAt: new Date("2026-07-17T11:48:00Z"),
    },
    companyName: "Stripe",
    enrichment: { score: 9, rationale: "Strong fit.", flags: {} },
  };
}
const opts = { dashboardBaseUrl: "https://peregrine.example", now: new Date("2026-07-17T12:00:00Z") };

describe("planInstantSend — transport selection", () => {
  it("uses the bot path when bot token and channel are present", () => {
    expect(
      planInstantSend({ botToken: true, alertChannel: "C1", webhook: true }),
    ).toEqual({ mode: "postMessage", channel: "C1" });
  });

  it("falls back to the webhook when a bot token has no alert channel", () => {
    expect(
      planInstantSend({ botToken: true, alertChannel: null, webhook: true }),
    ).toEqual({ mode: "webhook", channel: null });
  });

  it("uses the webhook when there is no bot token", () => {
    expect(
      planInstantSend({ botToken: false, alertChannel: "C1", webhook: true }),
    ).toEqual({ mode: "webhook", channel: null });
  });

  it("is 'none' when nothing is configured", () => {
    expect(
      planInstantSend({ botToken: false, alertChannel: null, webhook: false }),
    ).toEqual({ mode: "none", channel: null });
  });
});

describe("instant alert actions", () => {
  it("renders only link buttons, no interactive actions", () => {
    const message = buildInstantAlertBlocks(alertInput(), opts);
    const actions = (message.blocks as Array<{ type: string; elements?: Array<Record<string, unknown>> }>).find(
      (b) => b.type === "actions",
    );
    expect(actions?.elements?.map((element) => (element.text as { text: string }).text)).toEqual([
      "Apply",
      "Open in Peregrine",
    ]);
    for (const element of actions?.elements ?? []) {
      expect(element.url, "every alert button is a plain link").toEqual(expect.any(String));
      expect(element).not.toHaveProperty("action_id");
    }
  });
});
