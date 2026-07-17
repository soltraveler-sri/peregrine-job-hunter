import { createHmac, timingSafeEqual } from "node:crypto";
import { getEnv } from "@/env";

/**
 * Slack request signature verification (V5 §5.2) — hand-rolled HMAC, no
 * @slack/events-api (deprecated). Both Slack endpoints verify the RAW body
 * BEFORE any parsing: compute HMAC_SHA256(signing_secret, "v0:{ts}:{body}"),
 * constant-time compare to X-Slack-Signature, and reject a timestamp outside a
 * 300s window (replay guard). Pure and clock-injectable so the valid / invalid
 * / stale vectors are unit-testable with no network.
 */

export const SLACK_SIGNATURE_VERSION = "v0";
export const SLACK_REPLAY_WINDOW_SECONDS = 300;

export const SLACK_SIGNATURE_HEADER = "x-slack-signature";
export const SLACK_TIMESTAMP_HEADER = "x-slack-request-timestamp";

export interface SlackVerifyInput {
  signingSecret: string;
  /** X-Slack-Request-Timestamp header (seconds since epoch, as sent). */
  timestamp: string | null;
  /** X-Slack-Signature header, e.g. "v0=abc123…". */
  signature: string | null;
  /** The exact raw request body (await req.text() before parsing). */
  rawBody: string;
  /** Injectable clock (ms epoch) for deterministic tests. */
  now?: number;
}

export type SlackVerifyFailure =
  | "not_configured"
  | "missing_headers"
  | "stale_timestamp"
  | "bad_signature";

export type SlackVerifyResult = { ok: true } | { ok: false; reason: SlackVerifyFailure };

/** The canonical `v0={hex}` signature for a (timestamp, rawBody) pair. */
export function computeSlackSignature(
  signingSecret: string,
  timestamp: string,
  rawBody: string,
): string {
  const base = `${SLACK_SIGNATURE_VERSION}:${timestamp}:${rawBody}`;
  const digest = createHmac("sha256", signingSecret).update(base).digest("hex");
  return `${SLACK_SIGNATURE_VERSION}=${digest}`;
}

export function verifySlackSignature(input: SlackVerifyInput): SlackVerifyResult {
  if (!input.signingSecret) return { ok: false, reason: "not_configured" };
  if (!input.timestamp || !input.signature) return { ok: false, reason: "missing_headers" };

  const ts = Number(input.timestamp);
  if (!Number.isFinite(ts)) return { ok: false, reason: "missing_headers" };

  const nowSeconds = Math.floor((input.now ?? Date.now()) / 1000);
  if (Math.abs(nowSeconds - ts) > SLACK_REPLAY_WINDOW_SECONDS) {
    return { ok: false, reason: "stale_timestamp" };
  }

  const expected = computeSlackSignature(input.signingSecret, input.timestamp, input.rawBody);
  const expectedBuf = Buffer.from(expected);
  const actualBuf = Buffer.from(input.signature);
  // Length must match before timingSafeEqual (it throws on unequal lengths);
  // an unequal length is itself a mismatch.
  if (expectedBuf.length !== actualBuf.length) return { ok: false, reason: "bad_signature" };
  if (!timingSafeEqual(expectedBuf, actualBuf)) return { ok: false, reason: "bad_signature" };
  return { ok: true };
}

/**
 * Verify an inbound Slack Request against the configured signing secret. Reads
 * the RAW body the caller already extracted (never re-reads the stream). Env is
 * read here so route handlers stay thin; the pure core above is what tests hit.
 */
export function verifySlackRequest(headers: Headers, rawBody: string, now?: number): SlackVerifyResult {
  return verifySlackSignature({
    signingSecret: getEnv().SLACK_SIGNING_SECRET ?? "",
    timestamp: headers.get(SLACK_TIMESTAMP_HEADER),
    signature: headers.get(SLACK_SIGNATURE_HEADER),
    rawBody,
    now,
  });
}
