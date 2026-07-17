import { describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { jobsGetJobParams, jobsListOpportunitiesParams, opsGetPollStatusParams, trackerListApplicationsParams, watchlistListCompaniesParams } from "@/steerable/capabilities/meta";
import { getJob, listOpportunities } from "./jobs";
import { listApplications } from "./tracker";
import { listCompanies } from "./watchlist";
import { getPollStatus } from "./ops";

function selectOnlyDb(results: unknown[][]) {
  const select = vi.fn(() => {
    const rows = results.shift() ?? [];
    const chain: Record<string, unknown> = {};
    for (const name of ["from", "innerJoin", "leftJoin", "where", "orderBy", "limit"]) chain[name] = () => chain;
    chain.then = (resolve: (value: unknown[]) => unknown, reject?: (reason: unknown) => unknown) => Promise.resolve(rows).then(resolve, reject);
    return chain;
  });
  return { select } as unknown as Db;
}

function assertSelectOnly(db: Db) {
  expect("insert" in db).toBe(false);
  expect("update" in db).toBe(false);
  expect("delete" in db).toBe(false);
  expect(vi.mocked(db.select)).toHaveBeenCalled();
}

describe("steering read queries", () => {
  it("uses select-only bounded opportunity and job readers", async () => {
    const many = Array.from({ length: 60 }, (_, index) => ({ id: String(index), title: "PM", company: "Acme", score: 8, status: "new", trackStatus: null, route: "instant", postedAt: null }));
    const db = selectOnlyDb([many]);
    await expect(listOpportunities(jobsListOpportunitiesParams.parse({ limit: 50 }), db)).resolves.toHaveLength(50);
    assertSelectOnly(db);

    const jobDb = selectOnlyDb([[{ ...many[0], applyUrl: "https://example.com", firstSeenAt: new Date(), workplaceType: "remote", locationEligibility: "eligible", employmentType: "full_time", description: "x", rationale: null, enrichmentCreatedAt: null }]]);
    await expect(getJob(jobsGetJobParams.parse({ id: "00000000-0000-4000-8000-000000000001" }), jobDb)).resolves.toMatchObject({ id: "0" });
    assertSelectOnly(jobDb);
  });

  it("uses select-only bounded tracker, watchlist, and poll readers", async () => {
    const dated = new Date("2026-07-10T12:00:00.000Z");
    const trackerDb = selectOnlyDb([
      Array.from({ length: 60 }, (_, index) => ({ id: `job-${index}`, title: "PM", company: "Acme", stage: "saved", kind: "new", createdAt: dated })),
      Array.from({ length: 60 }, (_, index) => ({ id: `manual-${index}`, title: "PM", company: "Acme", stage: "saved", kind: "saved", createdAt: dated })),
    ]);
    await expect(listApplications(trackerListApplicationsParams.parse({ limit: 50 }), trackerDb)).resolves.toHaveLength(50);
    assertSelectOnly(trackerDb);

    const watchlistDb = selectOnlyDb([Array.from({ length: 120 }, (_, index) => ({ id: String(index), name: "Acme", ats: "greenhouse", tier: "A", status: "active", lastPolledAt: null, failures: 0 }))]);
    await expect(listCompanies(watchlistListCompaniesParams.parse({ limit: 100 }), watchlistDb)).resolves.toHaveLength(100);
    assertSelectOnly(watchlistDb);

    const pollDb = selectOnlyDb([Array.from({ length: 60 }, () => ({ startedAt: dated, finishedAt: dated, companiesPolled: 1, jobsNew: 1, errors: [] }))]);
    await expect(getPollStatus(opsGetPollStatusParams.parse({ limit: 50 }), pollDb)).resolves.toHaveLength(50);
    assertSelectOnly(pollDb);
  });
});
