import { describe, expect, it, vi } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "@/db/schema";

// A driverless drizzle instance: queries can be built and rendered to SQL, never run.
vi.mock("@/db/client", () => ({ getDb: () => drizzle.mock({ schema }) }));

import { listJobsQuery } from "./jobs-db";
import type { ListFilters } from "./jobs";

const since = new Date("2026-06-10T09:00:00Z");
const base: ListFilters = { since, all: false, limit: 25 };

function whereClause(filters: ListFilters): { sql: string; params: unknown[] } {
  const { sql, params } = listJobsQuery(filters, since).toSQL();
  return { sql: sql.slice(sql.indexOf(" where ")), params };
}

describe("listJobsQuery: what 'since' measures", () => {
  it("counts a scored job from its latest score, an unscored one from when it was first seen", () => {
    const { sql, params } = whereClause(base);
    // A job first seen before the last review but scored after it (held back by
    // --max-scores, deferred, backfilled or rescored) must still be listed.
    expect(sql).toMatch(/"latest"\."score" is not null and "latest"\."created_at" >= \$\d+/);
    expect(sql).toMatch(/"latest"\."score" is null and "jobs"\."first_seen_at" >= \$\d+/);
    expect(params).toContain(since.toISOString());
  });

  it("never filters scored jobs on firstSeenAt alone", () => {
    const { sql } = whereClause(base);
    expect(sql).not.toMatch(/^ where "jobs"\."first_seen_at" >= /);
  });

  it("with --all keeps the unscored branch, and without it requires a score", () => {
    expect(whereClause({ ...base, all: true }).sql).not.toMatch(/\) and "latest"\."score" is not null/);
    expect(whereClause(base).sql).toMatch(/\) and "latest"\."score" is not null/);
  });
});
