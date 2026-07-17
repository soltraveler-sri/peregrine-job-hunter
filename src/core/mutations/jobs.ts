import { eq } from "drizzle-orm";
import { getDb, type Db } from "@/db/client";
import { jobs, type JOB_STATUSES, type TRACK_STATUSES } from "@/db/schema";

export type JobStatus = (typeof JOB_STATUSES)[number];
export type TriageJobStatus = Extract<JobStatus, "applied" | "dismissed" | "archived">;
/** Settable targets: triage states plus "new" (the revert-a-mis-click path). */
export type SettableJobStatus = TriageJobStatus | Extract<JobStatus, "new">;
type TrackStatus = (typeof TRACK_STATUSES)[number];

export interface SetJobStatusInput {
  id: string;
  status: SettableJobStatus;
}

export interface JobStatusPriorFields {
  status: JobStatus;
  statusChangedAt: Date;
  /**
   * Captured so undo is lossless when the apply flip materializes a funnel
   * stage (see below): restoring `prior` also restores the pre-apply
   * trackStatus.
   */
  trackStatus: TrackStatus | null;
}

export async function setJobStatusMutation(
  input: SetJobStatusInput,
  db: Db = getDb(),
): Promise<{ id: string; status: JobStatus; statusChangedAt: Date; prior: JobStatusPriorFields } | null> {
  const [prior] = await db
    .select({
      status: jobs.status,
      statusChangedAt: jobs.statusChangedAt,
      trackStatus: jobs.trackStatus,
    })
    .from(jobs)
    .where(eq(jobs.id, input.id))
    .limit(1);
  if (!prior) return null;

  // One-way funnel sync (V6.75 §B): flipping a job to "applied" auto-enters it
  // into the funnel's Applied column by materializing trackStatus — but only
  // when the operator hasn't already placed it on the funnel (an existing
  // Interviewing/Offer/etc. stage must never be clobbered). Materializing (vs.
  // pure query derivation) makes membership durable if the job is later
  // archived, and keeps the funnel and lifecycle fields from fighting.
  const syncFunnelStage = input.status === "applied" && prior.trackStatus == null;
  // Symmetric un-sync: reverting applied → new clears ONLY the auto-
  // materialized Applied stage. An explicit later stage (interviewing/offer/…)
  // was operator-placed and always survives a lifecycle revert.
  const clearFunnelStage =
    input.status === "new" && prior.status === "applied" && prior.trackStatus === "applied";

  const [row] = await db
    .update(jobs)
    .set({
      status: input.status,
      statusChangedAt: new Date(),
      ...(syncFunnelStage ? { trackStatus: "applied" as TrackStatus } : {}),
      ...(clearFunnelStage ? { trackStatus: null } : {}),
    })
    .where(eq(jobs.id, input.id))
    .returning({ id: jobs.id, status: jobs.status, statusChangedAt: jobs.statusChangedAt });
  return row ? { ...row, prior } : null;
}

export async function restoreJobStatus(
  id: string,
  prior: JobStatusPriorFields,
  db: Db = getDb(),
): Promise<{ id: string; status: JobStatus; statusChangedAt: Date } | null> {
  const [row] = await db
    .update(jobs)
    .set(prior)
    .where(eq(jobs.id, id))
    .returning({ id: jobs.id, status: jobs.status, statusChangedAt: jobs.statusChangedAt });
  return row ?? null;
}
