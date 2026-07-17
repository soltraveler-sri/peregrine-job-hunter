import { NextResponse } from "next/server";
import { requireEnv } from "@/env";
import { runPoll } from "@/core/pipeline";
import { buildPollHooks } from "@/llm/poll-hooks";

/**
 * Poll endpoint (DESIGN.md §8), hit by Vercel Cron every 10 minutes.
 * Secured by CRON_SECRET; idempotent and safe under overlapping invocations
 * (poll_runs-based in-progress guard inside runPoll).
 */

export const dynamic = "force-dynamic";
export const maxDuration = 300; // §2.6

export async function GET(request: Request) {
  const secret = requireEnv("CRON_SECRET");
  const auth = request.headers.get("authorization");
  if (auth !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  // Polling schedule (operator-configured): outside the business-hours window
  // or on weekends, skip without polling — boards are inventory, so no posting
  // is lost (it's ingested when the window reopens). `?force` bypasses for
  // manual triggers (the dashboard "Poll now" calls runPoll directly, so it is
  // never gated). Cheap and runPoll-free, so it never touches the DB.
  if (!new URL(request.url).searchParams.has("force")) {
    const { getPollSchedule } = await import("@/core/settings");
    const { pollWindowState } = await import("@/core/poll-schedule");
    const state = pollWindowState(await getPollSchedule(), new Date());
    if (!state.open) {
      return NextResponse.json({ skipped: state.reason }, { status: 200 });
    }
  }

  const { classify, enrich } = await buildPollHooks();

  const summary = await runPoll({ classify, enrich });

  if (summary.skipped === "in_progress") {
    return NextResponse.json({ skipped: "in_progress" }, { status: 200 });
  }

  // Background drain of the ATS resolve queue (bulk imports defer slow
  // careers-page resolution here): a few companies per tick, time-budgeted,
  // capped attempts. Failures never fail the poll.
  let queueResolution = null;
  try {
    const { resolveQueuedCompanies } = await import("@/core/watchlist");
    queueResolution = await resolveQueuedCompanies({ limit: 3, budgetMs: 45_000 });
  } catch (error) {
    console.error(
      `resolve queue background pass failed: ${error instanceof Error ? error.message : error}`,
    );
  }

  return NextResponse.json({ ...summary, queueResolution }, { status: 200 });
}
