import { NextResponse } from "next/server";
import { requireEnv } from "@/env";
import { runDailyCheck } from "@/core/daily-check";
import { reapStaleRuns } from "@/core/pipeline";
import { getTimezone } from "@/core/settings";
import { resolveSlackTransport, sendViaTransport } from "@/notify/slack";

/**
 * Daily heartbeat (third cron, ~end of the operator's day): runs the daily
 * system check and sends ONE short Slack message — green and quiet when
 * everything is on cadence, specific about what failed when it isn't.
 */

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: Request) {
  const secret = requireEnv("CRON_SECRET");
  if (request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  // Reap orphaned poll runs before judging the day. The heartbeat fires at
  // 03:00 UTC, outside the poll window (13-23,0-1), so a run killed mid-flight
  // in the last tick before the window closed has no subsequent poll tick to
  // sweep it — without this it would be miscounted as "never finished" here.
  // Safe any time: the reaper only touches runs older than maxDuration.
  await reapStaleRuns();

  const check = await runDailyCheck();
  const timezone = await getTimezone();
  const { stats } = check;

  const dateLabel = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    weekday: "short",
    month: "short",
    day: "numeric",
  }).format(new Date());

  // Freshness telemetry (DESIGN-V2 §5.6): stale-gated count = the gate working;
  // "freshest alert ≤Xh" = the oldest instant alert's posting age, the visible
  // proof the operator is only pinged about new roles.
  const freshnessLine =
    stats.oldestAlertAgeHours === null
      ? `${stats.staleGated} stale-gated`
      : `${stats.staleGated} stale-gated · oldest alert ~${stats.oldestAlertAgeHours}h old`;
  const statsLine = `24h: ${stats.companiesPolled} polls · ${stats.jobsNew} new jobs · ${stats.classified}+${stats.enriched} classified/enriched · ${stats.escalated} escalated · ${stats.digested} digested · ${freshnessLine} · ~$${stats.costThisWeekUsd.toFixed(2)} this wk (mo $${stats.costMonthUsd.toFixed(2)})`;

  const icon = { green: "🟢", orange: "🟠", red: "🔴" }[check.status];
  const headline =
    check.status === "green"
      ? `On cadence: ${stats.runs} poll runs / 24h, max gap ${stats.maxGapMinutes}m.`
      : check.status === "orange"
        ? `*Degraded (still hunting):* ${check.orangeIssues.join(" · ")}`
        : `*FAILED:* ${check.redIssues.join(" · ")}${check.orangeIssues.length ? ` (also: ${check.orangeIssues.join(" · ")})` : ""}`;

  const text = `${icon} Peregrine ${check.status} — ${headline.replace(/\*/g, "")} ${statsLine}`;

  const message = {
    text,
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `${icon} *Peregrine daily check — ${dateLabel}*\n${headline}`,
        },
      },
      {
        type: "context",
        elements: [{ type: "mrkdwn", text: statsLine }],
      },
    ],
  };

  let delivered = false;
  const transport = await resolveSlackTransport();
  if (transport.mode !== "none") {
    const result = await sendViaTransport(message, transport);
    delivered = result.ok;
    if (!result.ok) console.error(JSON.stringify({ at: "heartbeat", status: result.status }));
  }

  return NextResponse.json({
    status: check.status,
    redIssues: check.redIssues,
    orangeIssues: check.orangeIssues,
    stats,
    delivered,
  });
}
