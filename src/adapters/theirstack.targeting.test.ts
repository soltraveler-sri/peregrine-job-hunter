import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetEnvCacheForTests } from "@/env";
import { DEFAULT_SENIORITY_POLICY } from "@/core/types";
import { DATA_SCIENCE_POLICY } from "@/core/testing/policies";
import { theirStackGeneralQuery, theirStackWatchlistQuery } from "@/core/targeting";
import { theirstackAdapter, THEIRSTACK_SEARCH_URL } from "./theirstack";

/**
 * The request-body contract of the policy-built passes (core/targeting.ts).
 * Every credit is spent at this boundary, so what is asked for here is what
 * is paid for.
 */

function stubSearch() {
  const calls: Array<Record<string, unknown>> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe(THEIRSTACK_SEARCH_URL);
      calls.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }),
  );
  return calls;
}

const context = {
  filterPolicy: DATA_SCIENCE_POLICY,
  seniorityPolicy: DEFAULT_SENIORITY_POLICY,
  blockedDomains: ["upwork.com", "agency.example"],
};

beforeEach(() => {
  vi.stubEnv("THEIRSTACK_API_KEY", "test-key");
  vi.stubEnv("DATABASE_URL", "postgres://user:pass@localhost/test");
  resetEnvCacheForTests();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetEnvCacheForTests();
});

describe("the general pass built from a remote-US data-science policy", () => {
  const policy = { ...DATA_SCIENCE_POLICY, sourcing: { ...DATA_SCIENCE_POLICY.sourcing, industryDenyIds: [104] } };
  const query = theirStackGeneralQuery(policy, { titles: [], creditBudget: 15, maxAgeDays: 2 });

  it("buys the remote tier only, since the policy accepts no hybrid or on-site state", async () => {
    const calls = stubSearch();
    await theirstackAdapter.fetchNew(query, null, context);
    expect(calls).toHaveLength(1);
    expect(calls[0].remote).toBe(true);
    expect(calls[0].job_country_code_or).toEqual(["US"]);
  });

  it("matches titles by phrase pattern, not by TheirStack's bag-of-words title filter", async () => {
    const calls = stubSearch();
    await theirstackAdapter.fetchNew(query, null, context);
    expect(calls[0].job_title_or).toBeUndefined();
    expect(calls[0].job_title_pattern_or).toEqual([
      "\\bdata\\s+scientist\\b",
      "\\bmachine\\s+learning\\s+engineer\\b",
      "\\bml\\s+engineer\\b",
      "\\bapplied\\s+scientist\\b",
      "\\bmlops\\b",
    ]);
    expect(calls[0].job_title_pattern_not).toEqual(query.titleExcludePatterns);
    expect(calls[0].job_title_pattern_not).toContain("\\bdirector\\b");
    expect(calls[0].job_title_pattern_not).toContain("\\bintern\\b");
  });

  it("denies only the industries the policy names, and none by default", async () => {
    let calls = stubSearch();
    await theirstackAdapter.fetchNew(query, null, context);
    expect(calls[0].industry_id_or).toBeUndefined();
    expect(calls[0].industry_id_not).toEqual([104]);
    vi.restoreAllMocks();
    calls = stubSearch();
    await theirstackAdapter.fetchNew(theirStackGeneralQuery(DATA_SCIENCE_POLICY, { titles: [] }), null, context);
    expect(calls[0].industry_id_not).toBeUndefined();
  });

  it("never asks for a blocked employer's postings", async () => {
    const calls = stubSearch();
    await theirstackAdapter.fetchNew(query, null, context);
    expect(calls[0].company_domain_not).toEqual(["upwork.com", "agency.example"]);
  });

  it("asks for no more than its budget, and a pay floor only when the policy sets one", async () => {
    let calls = stubSearch();
    await theirstackAdapter.fetchNew(query, null, context);
    expect(calls[0].limit).toBe(15);
    expect(calls[0].min_salary_usd).toBeUndefined();
    vi.restoreAllMocks();
    calls = stubSearch();
    const paid = theirStackGeneralQuery({ ...policy, sourcing: { ...policy.sourcing, minSalaryUsd: 120_000 } }, { titles: [] });
    await theirstackAdapter.fetchNew(paid, null, context);
    expect(calls[0].min_salary_usd).toBe(120_000);
  });
});

describe("the watchlist-target pass", () => {
  it("asks for remote postings only at the named companies, with no industry filter", async () => {
    const calls = stubSearch();
    const query = theirStackWatchlistQuery(
      { ...DATA_SCIENCE_POLICY, sourcing: { ...DATA_SCIENCE_POLICY.sourcing, industryDenyIds: [104] } },
      { titles: [], creditBudget: 10 },
    );
    await theirstackAdapter.fetchNew({ ...query, companyNames: ["Acme"] }, null, context);
    expect(calls).toHaveLength(1);
    expect(calls[0].remote).toBe(true);
    expect(calls[0].company_name_or).toEqual(["Acme"]);
    expect(calls[0].industry_id_not).toBeUndefined();
  });
});
