import { and, desc, eq, gte, ilike, or } from "drizzle-orm";
import { getDb, type Db } from "@/db/client";
import { companies, enrichments, jobs } from "@/db/schema";
import type { jobsGetJobParams, jobsListOpportunitiesParams } from "@/steerable/capabilities/meta";

export async function listOpportunities(
  params: ReturnType<typeof jobsListOpportunitiesParams.parse>,
  db: Db = getDb(),
) {
  const conditions = [
    params.status ? eq(jobs.status, params.status) : undefined,
    params.route ? eq(jobs.route, params.route) : undefined,
    params.minScore === undefined ? undefined : gte(enrichments.score, params.minScore),
    params.company ? ilike(companies.name, `%${params.company}%`) : undefined,
    params.text ? or(ilike(jobs.title, `%${params.text}%`), ilike(companies.name, `%${params.text}%`)) : undefined,
  ].filter(Boolean);
  const rows = await db
    .select({ id: jobs.id, title: jobs.title, company: companies.name, score: enrichments.score, status: jobs.status, trackStatus: jobs.trackStatus, route: jobs.route, postedAt: jobs.postedAt })
    .from(jobs)
    .innerJoin(companies, eq(companies.id, jobs.companyId))
    .leftJoin(enrichments, eq(enrichments.jobId, jobs.id))
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(enrichments.score), desc(jobs.firstSeenAt))
    .limit(params.limit);
  return rows.slice(0, params.limit).map((row) => ({ ...row, postedAt: row.postedAt?.toISOString() ?? null }));
}

export async function getJob(
  params: ReturnType<typeof jobsGetJobParams.parse>,
  db: Db = getDb(),
) {
  const [row] = await db
    .select({ id: jobs.id, title: jobs.title, company: companies.name, score: enrichments.score, status: jobs.status, trackStatus: jobs.trackStatus, route: jobs.route, applyUrl: jobs.applyUrl, postedAt: jobs.postedAt, firstSeenAt: jobs.firstSeenAt, workplaceType: jobs.workplaceType, locationEligibility: jobs.locationEligibility, employmentType: jobs.employmentType, description: jobs.descriptionHtml, rationale: enrichments.rationale, enrichmentCreatedAt: enrichments.createdAt })
    .from(jobs)
    .innerJoin(companies, eq(companies.id, jobs.companyId))
    .leftJoin(enrichments, eq(enrichments.jobId, jobs.id))
    .where(eq(jobs.id, params.id))
    .orderBy(desc(enrichments.createdAt))
    .limit(1);
  if (!row) return null;
  return {
    ...row,
    description: row.description.slice(0, 12_000),
    postedAt: row.postedAt?.toISOString() ?? null,
    firstSeenAt: row.firstSeenAt.toISOString(),
    enrichmentCreatedAt: row.enrichmentCreatedAt?.toISOString() ?? null,
  };
}
