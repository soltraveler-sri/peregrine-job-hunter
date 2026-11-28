import { NextResponse } from "next/server";
import { requireEnv } from "@/env";
import { runDigest } from "@/notify/digest";

/**
 * Digest endpoint (docs/history/DESIGN.md §8), hit by the second Vercel Cron on a frequent
 * intraday cadence (every ~30m in-window) so digest-band jobs ship within ~an
 * hour of posting. Same CRON_SECRET contract as /api/poll.
 */

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: Request) {
  const secret = requireEnv("CRON_SECRET");
  const auth = request.headers.get("authorization");
  if (auth !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const summary = await runDigest();
  return NextResponse.json(summary, { status: 200 });
}
