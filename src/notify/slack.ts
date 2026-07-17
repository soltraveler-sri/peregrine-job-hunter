import { eq, and, isNull } from "drizzle-orm";
import { getDb } from "@/db/client";
import { companies, enrichments, jobs, notifications, type JobRecord } from "@/db/schema";
import { getEnv } from "@/env";
import { getSlackAlertChannel, getSlackCoverLetterEnabled } from "@/core/settings";
import { buildInstantAlertBlocks, type SlackMessage } from "./blocks";
import { liveSlackPoster, type PostMessageResult, type SlackPoster } from "./slack-client";

/**
 * Slack sending (DESIGN.md §9). The (jobId, type) unique constraint on
 * notifications is the structural duplicate-send guarantee: the row is
 * claimed FIRST (insert-or-skip), the webhook fires after — overlapping
 * runs and retries can never double-send. Webhook failures are recorded on
 * the row (payload retained, sentAt stays null → retriable) and never
 * crash the run. The webhook URL is never logged.
 */

export function dashboardBaseUrl(): string {
  // Explicit override first (used for Slack deep links, §5.4), then the Vercel
  // production URL, then localhost.
  const explicit = getEnv().APP_BASE_URL;
  if (explicit) return explicit.replace(/\/+$/, "");
  const prod = process.env.VERCEL_PROJECT_PRODUCTION_URL;
  return prod ? `https://${prod}` : "http://localhost:3000";
}

export function slackConfigured(): boolean {
  return Boolean(getEnv().SLACK_WEBHOOK_URL);
}

export type SlackTransportMode = "postMessage" | "webhook" | "none";

export interface SlackTransport {
  mode: SlackTransportMode;
  /** Target channel for the postMessage path; null for webhook/none. */
  channel: string | null;
}

export interface InstantSendPlan extends SlackTransport {
  /** Render the interactive "Cover letter" button on the alert. */
  coverLetterButton: boolean;
}

/**
 * Pure send-path decision for the freshness-critical instant alert (closure #3).
 * The bot (chat.postMessage) path requires BOTH a bot token AND a configured
 * alert channel — threading has nowhere to attach without the channel — else the
 * webhook path is used byte-identically. The interactive "Cover letter" button
 * appears ONLY on the bot path AND only when the toggle is on, so with the toggle
 * off, or no bot token, the alert is exactly as it was. This function has no I/O
 * so the off-invariant (§8) is unit-tested directly.
 */
export function planInstantSend(input: {
  botToken: boolean;
  alertChannel: string | null;
  webhook: boolean;
  coverLetterEnabled: boolean;
}): InstantSendPlan {
  if (input.botToken && input.alertChannel) {
    return {
      mode: "postMessage",
      channel: input.alertChannel,
      coverLetterButton: input.coverLetterEnabled,
    };
  }
  if (input.webhook) return { mode: "webhook", channel: null, coverLetterButton: false };
  return { mode: "none", channel: null, coverLetterButton: false };
}

/**
 * Resolve the transport for non-instant sends (digest, heartbeat): prefer the
 * bot path when configured (bot token + alert channel), else the webhook. These
 * carry no interactive button and capture no ts, but should ride the bot path
 * when it is the only thing configured.
 */
export async function resolveSlackTransport(): Promise<SlackTransport> {
  const env = getEnv();
  if (env.SLACK_BOT_TOKEN) {
    const channel = await getSlackAlertChannel();
    if (channel) return { mode: "postMessage", channel };
  }
  if (env.SLACK_WEBHOOK_URL) return { mode: "webhook", channel: null };
  return { mode: "none", channel: null };
}

/**
 * Send a prepared message over a resolved transport. The webhook branch is the
 * unchanged `postToWebhook`; the postMessage branch goes through the injectable
 * poster (defaults to the live bot client). Returns ts/channel on the bot path.
 */
export async function sendViaTransport(
  message: SlackMessage,
  transport: SlackTransport,
  options: { threadTs?: string; poster?: SlackPoster } = {},
): Promise<{ ok: boolean; status: number; error?: string; ts?: string; channel?: string }> {
  if (transport.mode === "postMessage" && transport.channel) {
    const poster = options.poster ?? liveSlackPoster();
    return poster.postMessage({
      channel: transport.channel,
      message,
      threadTs: options.threadTs,
    });
  }
  if (transport.mode === "webhook") {
    return postToWebhook(message);
  }
  return { ok: false, status: 0, error: "slack not configured" };
}

export async function postToWebhook(
  message: SlackMessage,
): Promise<{ ok: boolean; status: number; error?: string }> {
  const url = getEnv().SLACK_WEBHOOK_URL;
  if (!url) return { ok: false, status: 0, error: "SLACK_WEBHOOK_URL not configured" };
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: message.text, blocks: message.blocks }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      const body = (await response.text()).slice(0, 200);
      return { ok: false, status: response.status, error: body };
    }
    return { ok: true, status: response.status };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export type InstantSendOutcome = "sent" | "deduped" | "failed" | "not_configured";

/**
 * Send the instant alert for a job. Idempotent: the notifications row is
 * the gate — an existing sent row short-circuits; an existing unsent row
 * (prior failure) is retried. The claim-first / send-after ordering and the
 * (jobId, type) unique constraint are the single-send guarantee and are
 * UNCHANGED by the Phase-2 bot path (closure #3): the transport is chosen only
 * after the row is claimed, and a bot-sent alert additionally records its
 * message ts/channel so a "Cover letter" thread can attach.
 */
export async function sendInstantAlert(
  job: JobRecord,
  options: { poster?: SlackPoster } = {},
): Promise<InstantSendOutcome> {
  const db = getDb();

  // Claim or find the (jobId, 'instant') row.
  const inserted = await db
    .insert(notifications)
    .values({ jobId: job.id, channel: "slack", type: "instant" })
    .onConflictDoNothing()
    .returning({ id: notifications.id });

  let rowId: string;
  if (inserted.length > 0) {
    rowId = inserted[0].id;
  } else {
    const [existing] = await db
      .select({ id: notifications.id, sentAt: notifications.sentAt })
      .from(notifications)
      .where(and(eq(notifications.jobId, job.id), eq(notifications.type, "instant")))
      .limit(1);
    if (!existing) return "failed"; // should not happen
    if (existing.sentAt) return "deduped"; // structural guarantee in action
    rowId = existing.id; // prior failed attempt — retry below
  }

  const env = getEnv();
  const [alertChannel, coverLetterEnabled] = await Promise.all([
    getSlackAlertChannel(),
    getSlackCoverLetterEnabled(),
  ]);
  const plan = planInstantSend({
    botToken: Boolean(env.SLACK_BOT_TOKEN),
    alertChannel,
    webhook: Boolean(env.SLACK_WEBHOOK_URL),
    coverLetterEnabled,
  });
  if (plan.mode === "none") return "not_configured";

  const [company] = await db
    .select({ name: companies.name })
    .from(companies)
    .where(eq(companies.id, job.companyId))
    .limit(1);
  const [enrichment] = await db
    .select()
    .from(enrichments)
    .where(eq(enrichments.jobId, job.id))
    .limit(1);

  const message = buildInstantAlertBlocks(
    {
      job: {
        id: job.id,
        title: job.title,
        applyUrl: job.applyUrl,
        source: job.source,
        workplaceType: job.workplaceType,
        locationEligibility: job.locationEligibility,
        compMin: job.compMin,
        compMax: job.compMax,
        compCurrency: job.compCurrency,
        postedAt: job.postedAt,
        firstSeenAt: job.firstSeenAt,
      },
      companyName: company?.name ?? "(unknown)",
      enrichment: {
        score: enrichment?.score ?? null,
        rationale: enrichment?.rationale ?? null,
        flags: enrichment?.flags ?? {},
      },
    },
    { dashboardBaseUrl: dashboardBaseUrl(), coverLetterButton: plan.coverLetterButton },
  );

  const result: PostMessageResult | { ok: boolean; status: number; error?: string } =
    plan.mode === "postMessage"
      ? await (options.poster ?? liveSlackPoster()).postMessage({
          channel: plan.channel!,
          message,
        })
      : await postToWebhook(message);
  if (result.ok) {
    const ts = "ts" in result ? result.ts : undefined;
    const channel = "channel" in result ? result.channel : undefined;
    await db
      .update(notifications)
      .set({
        sentAt: new Date(),
        payload: { message },
        // Capture the thread anchor ONLY on the bot path (webhook has no ts).
        ...(plan.mode === "postMessage"
          ? { slackChannelId: channel ?? plan.channel, slackMessageTs: ts ?? null }
          : {}),
      })
      .where(eq(notifications.id, rowId));
    await db
      .update(jobs)
      .set({ status: "alerted", statusChangedAt: new Date() })
      .where(and(eq(jobs.id, job.id), eq(jobs.status, "new")));
    return "sent";
  }

  await db
    .update(notifications)
    .set({ payload: { message, error: { status: result.status, detail: result.error } } })
    .where(and(eq(notifications.id, rowId), isNull(notifications.sentAt)));
  console.error(
    JSON.stringify({ at: "sendInstantAlert", jobId: job.id, status: result.status }),
  );
  return "failed";
}
