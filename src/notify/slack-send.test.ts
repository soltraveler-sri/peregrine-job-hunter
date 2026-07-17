import { describe, expect, it } from "vitest";
import { planInstantSend } from "./slack";
import { buildInstantAlertBlocks, type InstantAlertInput } from "./blocks";

/**
 * Send-path selection (V5 §5.4, closure #3) and the OFF-INVARIANT (§8, closure
 * #8): with the toggle off and/or no bot token, the instant alert is byte-for-
 * byte what it was — webhook transport, and no "Cover letter" button. Pure, no
 * DB/network.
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

function hasLetterStart(message: ReturnType<typeof buildInstantAlertBlocks>): boolean {
  return JSON.stringify(message.blocks).includes('"letter_start"');
}

describe("planInstantSend — transport + button gating", () => {
  it("uses the bot path with the button when bot token + channel + toggle are all present", () => {
    expect(
      planInstantSend({ botToken: true, alertChannel: "C1", webhook: true, coverLetterEnabled: true }),
    ).toEqual({ mode: "postMessage", channel: "C1", coverLetterButton: true });
  });

  it("uses the bot path but NO button when the toggle is off", () => {
    expect(
      planInstantSend({ botToken: true, alertChannel: "C1", webhook: true, coverLetterEnabled: false }),
    ).toEqual({ mode: "postMessage", channel: "C1", coverLetterButton: false });
  });

  it("falls back to the webhook (no button) when a bot token has no alert channel", () => {
    expect(
      planInstantSend({ botToken: true, alertChannel: null, webhook: true, coverLetterEnabled: true }),
    ).toEqual({ mode: "webhook", channel: null, coverLetterButton: false });
  });

  it("uses the webhook (no button) when there is no bot token", () => {
    expect(
      planInstantSend({ botToken: false, alertChannel: "C1", webhook: true, coverLetterEnabled: true }),
    ).toEqual({ mode: "webhook", channel: null, coverLetterButton: false });
  });

  it("is 'none' when nothing is configured", () => {
    expect(
      planInstantSend({ botToken: false, alertChannel: null, webhook: false, coverLetterEnabled: true }),
    ).toEqual({ mode: "none", channel: null, coverLetterButton: false });
  });
});

describe("off-invariant — the alert is unchanged when the feature is off", () => {
  it("renders NO Cover letter button by default (webhook path)", () => {
    const message = buildInstantAlertBlocks(alertInput(), opts);
    expect(hasLetterStart(message)).toBe(false);
  });

  it("toggling the button off is byte-identical to omitting the option", () => {
    const omitted = buildInstantAlertBlocks(alertInput(), opts);
    const explicitOff = buildInstantAlertBlocks(alertInput(), { ...opts, coverLetterButton: false });
    expect(JSON.stringify(explicitOff)).toBe(JSON.stringify(omitted));
  });

  it("renders the Cover letter button (action_id letter_start, value=jobId) only when enabled on the bot path", () => {
    const on = buildInstantAlertBlocks(alertInput(), { ...opts, coverLetterButton: true });
    expect(hasLetterStart(on)).toBe(true);
    const actions = (on.blocks as Array<{ type: string; elements?: Array<Record<string, unknown>> }>).find(
      (b) => b.type === "actions",
    );
    const button = actions?.elements?.find((e) => e.action_id === "letter_start");
    expect(button?.value).toBe("job-1");
  });
});
