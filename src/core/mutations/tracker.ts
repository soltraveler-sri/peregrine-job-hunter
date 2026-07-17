import { eq } from "drizzle-orm";
import { getDb, type Db } from "@/db/client";
import {
  jobs,
  trackedApplications,
  type TrackedApplicationRecord,
  type NewTrackedApplicationRecord,
  type TRACK_STATUSES,
} from "@/db/schema";

export type TrackStatus = (typeof TRACK_STATUSES)[number];

export interface CreateTrackedApplicationInput {
  title: string;
  company?: string;
  status: TrackStatus;
  description?: string;
}

export interface UpdateTrackedApplicationInput extends CreateTrackedApplicationInput {
  id: string;
}

export interface SetTrackedApplicationStageInput {
  id: string;
  status: TrackStatus;
}

export interface SetJobTrackStatusInput {
  id: string;
  status: TrackStatus | null;
}

export interface TrackedApplicationPriorFields {
  title: string;
  company: string;
  status: TrackStatus;
  description: string;
  updatedAt: Date;
}

export interface JobTrackStatusPriorFields {
  trackStatus: TrackStatus | null;
}

export async function createTrackedApplicationMutation(
  input: CreateTrackedApplicationInput,
  db: Db = getDb(),
): Promise<TrackedApplicationRecord> {
  const [row] = await db
    .insert(trackedApplications)
    .values({
      title: input.title,
      company: input.company ?? "",
      status: input.status,
      description: input.description ?? "",
    })
    .returning();
  return row;
}

export async function updateTrackedApplicationMutation(
  input: UpdateTrackedApplicationInput,
  db: Db = getDb(),
): Promise<{ row: TrackedApplicationRecord; prior: TrackedApplicationPriorFields } | null> {
  const [prior] = await db
    .select({
      title: trackedApplications.title,
      company: trackedApplications.company,
      status: trackedApplications.status,
      description: trackedApplications.description,
      updatedAt: trackedApplications.updatedAt,
    })
    .from(trackedApplications)
    .where(eq(trackedApplications.id, input.id))
    .limit(1);
  if (!prior) return null;

  const [row] = await db
    .update(trackedApplications)
    .set({
      title: input.title,
      company: input.company ?? "",
      status: input.status,
      description: input.description ?? "",
      updatedAt: new Date(),
    })
    .where(eq(trackedApplications.id, input.id))
    .returning();
  return row ? { row, prior } : null;
}

export async function setTrackedApplicationStageMutation(
  input: SetTrackedApplicationStageInput,
  db: Db = getDb(),
): Promise<{ row: TrackedApplicationRecord; prior: Pick<TrackedApplicationPriorFields, "status" | "updatedAt"> } | null> {
  const [prior] = await db
    .select({ status: trackedApplications.status, updatedAt: trackedApplications.updatedAt })
    .from(trackedApplications)
    .where(eq(trackedApplications.id, input.id))
    .limit(1);
  if (!prior) return null;

  const [row] = await db
    .update(trackedApplications)
    .set({ status: input.status, updatedAt: new Date() })
    .where(eq(trackedApplications.id, input.id))
    .returning();
  return row ? { row, prior } : null;
}

export async function deleteTrackedApplicationMutation(
  id: string,
  db: Db = getDb(),
): Promise<TrackedApplicationRecord | null> {
  const [row] = await db
    .delete(trackedApplications)
    .where(eq(trackedApplications.id, id))
    .returning();
  return row ?? null;
}

export async function setJobTrackStatusMutation(
  input: SetJobTrackStatusInput,
  db: Db = getDb(),
): Promise<{ id: string; trackStatus: TrackStatus | null; prior: JobTrackStatusPriorFields } | null> {
  const [prior] = await db
    .select({ trackStatus: jobs.trackStatus })
    .from(jobs)
    .where(eq(jobs.id, input.id))
    .limit(1);
  if (!prior) return null;

  const [row] = await db
    .update(jobs)
    .set({ trackStatus: input.status })
    .where(eq(jobs.id, input.id))
    .returning({ id: jobs.id, trackStatus: jobs.trackStatus });
  return row ? { ...row, prior } : null;
}

export async function restoreTrackedApplicationFields(
  id: string,
  prior: TrackedApplicationPriorFields,
  db: Db = getDb(),
): Promise<TrackedApplicationRecord | null> {
  const [row] = await db
    .update(trackedApplications)
    .set(prior)
    .where(eq(trackedApplications.id, id))
    .returning();
  return row ?? null;
}

export async function restoreTrackedApplicationStage(
  id: string,
  prior: Pick<TrackedApplicationPriorFields, "status" | "updatedAt">,
  db: Db = getDb(),
): Promise<TrackedApplicationRecord | null> {
  const [row] = await db
    .update(trackedApplications)
    .set(prior)
    .where(eq(trackedApplications.id, id))
    .returning();
  return row ?? null;
}

export async function restoreJobTrackStatus(
  id: string,
  prior: JobTrackStatusPriorFields,
  db: Db = getDb(),
): Promise<{ id: string; trackStatus: TrackStatus | null } | null> {
  const [row] = await db
    .update(jobs)
    .set(prior)
    .where(eq(jobs.id, id))
    .returning({ id: jobs.id, trackStatus: jobs.trackStatus });
  return row ?? null;
}

export async function restoreTrackedApplicationRows(
  rows: NewTrackedApplicationRecord[],
  db: Db = getDb(),
): Promise<void> {
  if (rows.length > 0) await db.insert(trackedApplications).values(rows);
}
