import { and, eq, inArray, isNull } from "drizzle-orm";
import { getDb } from "@/db/client";
import { companies, enrichments, jobs, notifications } from "@/db/schema";
import { getTimezone, SETTING_KEYS, writeSetting } from "@/core/settings";
import { z } from "zod";
import { buildDigestBlocks, type DigestItem } from "./blocks";
import { dashboardBaseUrl, resolveSlackTransport, sendViaTransport } from "./slack";

/**
 * Digest (DESIGN.md §8-9): collect digest-routed jobs not yet notified, send
 * ONE grouped message (score desc), mark them digested. Runs on a frequent
 * intraday cadence (every ~30m inside the polling window) so digest-band jobs
 * land within ~an hour of posting rather than waiting for a once-a-day sweep.
 * Empty digest → no message. The (jobId, 'digest') unique constraint plus
 * claim-then-send ordering makes overlapping runs safe; a failed send
 * leaves rows unsent (retried next digest) and jobs un-flipped.
 */

export interface DigestSummary {
  candidates: number;
  sent: number;
  skipped: "empty" | "not_configured" | null;
  webhookStatus?: number;
  error?: string;
}

export async function runDigest(): Promise<DigestSummary> {
  const db = getDb();

  // Liveness marker for the daily check — written even when the digest is
  // empty, so "the digest cron is running" is observable independent of
  // whether anything was sent.
  await writeSetting(
    SETTING_KEYS.lastDigestRunAt,
    z.iso.datetime({ offset: true }),
    new Date().toISOString(),
  );

  const candidates = await db
    .select({
      jobId: jobs.id,
      title: jobs.title,
      applyUrl: jobs.applyUrl,
      locationEligibility: jobs.locationEligibility,
      postedAt: jobs.postedAt,
      firstSeenAt: jobs.firstSeenAt,
      companyName: companies.name,
      score: enrichments.score,
    })
    .from(jobs)
    .innerJoin(companies, eq(companies.id, jobs.companyId))
    .leftJoin(enrichments, eq(enrichments.jobId, jobs.id))
    .where(and(eq(jobs.route, "digest"), eq(jobs.status, "new")));

  if (candidates.length === 0) return { candidates: 0, sent: 0, skipped: "empty" };
  const transport = await resolveSlackTransport();
  if (transport.mode === "none") {
    return { candidates: candidates.length, sent: 0, skipped: "not_configured" };
  }

  // Claim rows first; jobs already claimed by a concurrent run drop out.
  for (const candidate of candidates) {
    await db
      .insert(notifications)
      .values({ jobId: candidate.jobId, channel: "slack", type: "digest" })
      .onConflictDoNothing();
  }
  const claimed = await db
    .select({ id: notifications.id, jobId: notifications.jobId })
    .from(notifications)
    .where(
      and(
        inArray(
          notifications.jobId,
          candidates.map((c) => c.jobId),
        ),
        eq(notifications.type, "digest"),
        isNull(notifications.sentAt),
      ),
    );
  if (claimed.length === 0) return { candidates: candidates.length, sent: 0, skipped: "empty" };

  const claimedIds = new Set(claimed.map((row) => row.jobId));
  const items: DigestItem[] = candidates
    .filter((c) => claimedIds.has(c.jobId))
    .map((c) => ({
      jobId: c.jobId,
      title: c.title,
      companyName: c.companyName,
      score: c.score,
      locationEligibility: c.locationEligibility,
      applyUrl: c.applyUrl,
      postedAt: c.postedAt,
      firstSeenAt: c.firstSeenAt,
    }));

  const timezone = await getTimezone();
  const message = buildDigestBlocks(items, { dashboardBaseUrl: dashboardBaseUrl(), timezone });

  const result = await sendViaTransport(message, transport);
  if (!result.ok) {
    // Rows stay unsent → retried on the next digest; jobs stay `new`.
    console.error(JSON.stringify({ at: "runDigest", status: result.status }));
    return {
      candidates: candidates.length,
      sent: 0,
      skipped: null,
      webhookStatus: result.status,
      error: result.error,
    };
  }

  const sentAt = new Date();
  await db
    .update(notifications)
    .set({ sentAt, payload: { message } })
    .where(
      inArray(
        notifications.id,
        claimed.map((row) => row.id),
      ),
    );
  await db
    .update(jobs)
    .set({ status: "digested", statusChangedAt: sentAt })
    .where(
      and(
        inArray(jobs.id, [...claimedIds]),
        eq(jobs.status, "new"),
      ),
    );

  return { candidates: candidates.length, sent: items.length, skipped: null, webhookStatus: result.status };
}
