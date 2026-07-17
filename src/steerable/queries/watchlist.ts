import { and, asc, desc, eq } from "drizzle-orm";
import { getDb, type Db } from "@/db/client";
import { companies } from "@/db/schema";
import type { watchlistListCompaniesParams } from "@/steerable/capabilities/meta";

export async function listCompanies(
  params: ReturnType<typeof watchlistListCompaniesParams.parse>,
  db: Db = getDb(),
) {
  const conditions = [params.status ? eq(companies.status, params.status) : undefined, params.tier ? eq(companies.tier, params.tier) : undefined].filter(Boolean);
  const rows = await db.select({ id: companies.id, name: companies.name, ats: companies.atsType, tier: companies.tier, status: companies.status, lastPolledAt: companies.lastPolledAt, failures: companies.consecutiveFailures })
    .from(companies).where(conditions.length ? and(...conditions) : undefined).orderBy(asc(companies.tier), desc(companies.consecutiveFailures), asc(companies.name)).limit(params.limit);
  return rows.slice(0, params.limit).map((row) => ({ ...row, lastPolledAt: row.lastPolledAt?.toISOString() ?? null }));
}
