import { desc } from "drizzle-orm";
import { getDb, type Db } from "@/db/client";
import { pollRuns } from "@/db/schema";
import { getCostReport, getUsageThisWeek } from "@/llm/caps";
import type { opsGetPollStatusParams } from "@/steerable/capabilities/meta";

export async function getPollStatus(
  params: ReturnType<typeof opsGetPollStatusParams.parse>,
  db: Db = getDb(),
) {
  const rows = await db.select({ startedAt: pollRuns.startedAt, finishedAt: pollRuns.finishedAt, companiesPolled: pollRuns.companiesPolled, jobsNew: pollRuns.jobsNew, errors: pollRuns.errors })
    .from(pollRuns).orderBy(desc(pollRuns.startedAt)).limit(params.limit);
  return rows.slice(0, params.limit).map((row) => ({ ...row, startedAt: row.startedAt.toISOString(), finishedAt: row.finishedAt?.toISOString() ?? null, errors: row.errors.slice(0, 20).map((error) => ({ companyId: error.companyId, message: error.message.slice(0, 280) })) }));
}

export async function getUsage() {
  const [usage, cost] = await Promise.all([getUsageThisWeek(), getCostReport()]);
  return { usage, cost: { thisWeek: cost.thisWeek.slice(0, 3), thisWeekTotalUsd: cost.thisWeekTotalUsd, monthTotalUsd: cost.monthTotalUsd } };
}
