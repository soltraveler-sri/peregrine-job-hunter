import { desc, eq, isNull } from "drizzle-orm";
import { getDb, type Db } from "@/db/client";
import { companies, jobs, trackedApplications } from "@/db/schema";
import type { trackerListApplicationsParams } from "@/steerable/capabilities/meta";

export async function listApplications(
  params: ReturnType<typeof trackerListApplicationsParams.parse>,
  db: Db = getDb(),
) {
  const pipeline = await db
    .select({ id: jobs.id, title: jobs.title, company: companies.name, stage: jobs.trackStatus, kind: jobs.status, createdAt: jobs.firstSeenAt })
    .from(jobs)
    .innerJoin(companies, eq(companies.id, jobs.companyId))
    .where(params.stage === undefined ? undefined : params.stage === null ? isNull(jobs.trackStatus) : eq(jobs.trackStatus, params.stage))
    .orderBy(desc(jobs.firstSeenAt))
    .limit(params.limit);
  const manual = params.stage === null
    ? []
    : await db.select({ id: trackedApplications.id, title: trackedApplications.title, company: trackedApplications.company, stage: trackedApplications.status, kind: trackedApplications.status, createdAt: trackedApplications.createdAt })
      .from(trackedApplications)
      .where(params.stage === undefined ? undefined : eq(trackedApplications.status, params.stage))
      .orderBy(desc(trackedApplications.createdAt))
      .limit(params.limit);
  return [...pipeline.map((row) => ({ ...row, source: "pipeline" as const, createdAt: row.createdAt.toISOString() })), ...manual.map((row) => ({ ...row, source: "manual" as const, createdAt: row.createdAt.toISOString() }))]
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
    .slice(0, params.limit);
}
