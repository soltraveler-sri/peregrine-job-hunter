import { NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import { notifications, settings } from "@/db/schema";
import { envPresence } from "@/env";
import { SETTING_KEYS } from "@/core/settings";
import { getPollHealth, TIER_INTERVAL_MINUTES } from "@/core/pipeline";
import { getUsageThisWeek } from "@/llm/caps";

/**
 * Deep health check (docs/history/DESIGN.md §12).
 *   ok       — everything answers and the pipeline is fresh
 *   degraded — last successful poll > 3× tier-A interval, or last-run error
 *              rate > 25%, while core dependencies still answer
 *   fail     — db/settings unavailable (503)
 */

export const dynamic = "force-dynamic";

const DEGRADED_POLL_AGE_MINUTES = TIER_INTERVAL_MINUTES.A * 3;
const DEGRADED_ERROR_RATE = 0.25;

type CheckValue = string | number | boolean | null;

export async function GET() {
  const checks: Record<string, CheckValue> = {};
  let failed = false;
  let degraded = false;

  try {
    const db = getDb();
    await db.execute(sql`select 1`);
    checks.db = "ok";

    const rows = await db
      .select({ key: settings.key })
      .from(settings)
      .where(sql`${settings.key} = ${SETTING_KEYS.filterPolicy}`)
      .limit(1);
    if (rows.length > 0) {
      checks.settings = "ok";
    } else {
      checks.settings = "missing_filter_policy";
      failed = true;
    }
  } catch (error) {
    checks.db = `fail: ${error instanceof Error ? error.message : "unknown"}`;
    checks.settings = "unreachable";
    failed = true;
  }

  try {
    const presence = envPresence();
    checks.envDatabaseUrl = presence.databaseUrl;
    checks.anthropicConfigured = presence.anthropicApiKey;
    checks.slackConfigured = presence.slackWebhookUrl;
    checks.cronSecretConfigured = presence.cronSecret;
    checks.dashboardPasswordConfigured = presence.dashboardPassword;
    checks.googleOauthConfigured = presence.googleOauth;
  } catch (error) {
    checks.env = `fail: ${error instanceof Error ? error.message : "unknown"}`;
    failed = true;
  }

  if (!failed) {
    try {
      const poll = await getPollHealth();
      checks.lastPollAgeMinutes = poll.lastPollAgeMinutes;
      checks.lastPollErrors = poll.lastRunErrors;
      checks.lastPollErrorRate =
        poll.lastRunErrorRate === null ? null : Math.round(poll.lastRunErrorRate * 100) / 100;

      if (poll.lastPollAgeMinutes === null) {
        // No completed run yet — informational, not degraded: a fresh
        // deploy shouldn't page anyone before the first cron tick.
        checks.pollFreshness = "no_runs_yet";
      } else if (poll.lastPollAgeMinutes > DEGRADED_POLL_AGE_MINUTES) {
        checks.pollFreshness = "stale";
        degraded = true;
      } else {
        checks.pollFreshness = "ok";
      }
      if ((poll.lastRunErrorRate ?? 0) > DEGRADED_ERROR_RATE) {
        checks.lastRunErrorRateStatus = "high";
        degraded = true;
      }

      const usage = await getUsageThisWeek();
      checks.classifierCallsRemaining = usage.classifier.remaining;
      checks.enrichmentCallsRemaining = usage.enrichment.remaining;

      const db = getDb();
      const [lastDigest] = await db
        .select({ sentAt: notifications.sentAt })
        .from(notifications)
        .where(
          sql`${notifications.type} = 'digest' and ${notifications.sentAt} is not null`,
        )
        .orderBy(sql`${notifications.sentAt} desc`)
        .limit(1);
      checks.lastDigestAgeHours = lastDigest?.sentAt
        ? Math.round(((Date.now() - lastDigest.sentAt.getTime()) / 3_600_000) * 10) / 10
        : null;
    } catch (error) {
      checks.pipeline = `fail: ${error instanceof Error ? error.message : "unknown"}`;
      degraded = true;
    }
  }

  const status = failed ? "fail" : degraded ? "degraded" : "ok";
  return NextResponse.json({ status, checks }, { status: failed ? 503 : 200 });
}
