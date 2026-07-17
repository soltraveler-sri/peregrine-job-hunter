import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  computeSlackSignature,
  verifySlackSignature,
  SLACK_REPLAY_WINDOW_SECONDS,
} from "./slack-verify";

/**
 * Slack signature verification vectors (V5 §5.2 / §7 Phase 2): valid, tampered,
 * stale, and missing-header. The "known vector" is an INDEPENDENT HMAC computed
 * with node crypto (not a call back into computeSlackSignature) so the algorithm
 * itself is pinned, not just its own round-trip.
 */

const SECRET = "8f742231b10e8888abcd99yyyzzz85a5";
const TIMESTAMP = "1600000000";
const BODY = "token=abc&team_id=T1&type=event_callback&event_id=Ev1";
const NOW_MS = Number(TIMESTAMP) * 1000;

function independentSignature(secret: string, ts: string, body: string): string {
  return `v0=${createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex")}`;
}

describe("computeSlackSignature", () => {
  it("matches an independent v0 HMAC of 'v0:{ts}:{body}'", () => {
    expect(computeSlackSignature(SECRET, TIMESTAMP, BODY)).toBe(
      independentSignature(SECRET, TIMESTAMP, BODY),
    );
  });
});

describe("verifySlackSignature", () => {
  const good = independentSignature(SECRET, TIMESTAMP, BODY);

  it("accepts a correctly-signed, in-window request", () => {
    expect(
      verifySlackSignature({
        signingSecret: SECRET,
        timestamp: TIMESTAMP,
        signature: good,
        rawBody: BODY,
        now: NOW_MS,
      }),
    ).toEqual({ ok: true });
  });

  it("rejects a tampered body (signature no longer matches)", () => {
    expect(
      verifySlackSignature({
        signingSecret: SECRET,
        timestamp: TIMESTAMP,
        signature: good,
        rawBody: `${BODY}&injected=1`,
        now: NOW_MS,
      }),
    ).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("rejects a wrong signing secret", () => {
    expect(
      verifySlackSignature({
        signingSecret: "not-the-secret",
        timestamp: TIMESTAMP,
        signature: good,
        rawBody: BODY,
        now: NOW_MS,
      }),
    ).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("rejects a timestamp outside the replay window", () => {
    const staleNow = NOW_MS + (SLACK_REPLAY_WINDOW_SECONDS + 5) * 1000;
    expect(
      verifySlackSignature({
        signingSecret: SECRET,
        timestamp: TIMESTAMP,
        signature: good,
        rawBody: BODY,
        now: staleNow,
      }),
    ).toEqual({ ok: false, reason: "stale_timestamp" });
  });

  it("accepts a timestamp at the exact window edge", () => {
    const edgeNow = NOW_MS + SLACK_REPLAY_WINDOW_SECONDS * 1000;
    expect(
      verifySlackSignature({
        signingSecret: SECRET,
        timestamp: TIMESTAMP,
        signature: good,
        rawBody: BODY,
        now: edgeNow,
      }).ok,
    ).toBe(true);
  });

  it("rejects missing headers and an unconfigured secret", () => {
    expect(
      verifySlackSignature({ signingSecret: SECRET, timestamp: null, signature: good, rawBody: BODY }).ok,
    ).toBe(false);
    expect(
      verifySlackSignature({ signingSecret: SECRET, timestamp: TIMESTAMP, signature: null, rawBody: BODY }),
    ).toEqual({ ok: false, reason: "missing_headers" });
    expect(
      verifySlackSignature({ signingSecret: "", timestamp: TIMESTAMP, signature: good, rawBody: BODY }),
    ).toEqual({ ok: false, reason: "not_configured" });
  });
});
