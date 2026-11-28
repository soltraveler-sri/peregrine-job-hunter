import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetEnvCacheForTests } from "@/env";
import { DEFAULT_SENIORITY_POLICY } from "@/core/types";
import { DATA_SCIENCE_POLICY } from "@/core/testing/policies";
import type { FeedFetchContext } from "./types";
import {
  theirstackAdapter,
  THEIRSTACK_SEARCH_URL,
  deriveSeniorTitleExclude,
  deriveSeniorSmallCoPatterns,
  DEFAULT_SENIOR_SMALL_CO_MAX_EMPLOYEES,
} from "./theirstack";

/**
 * Seniority split at the fetch, when the policy names seniority terms: general
 * discovery passes never pay a credit for a senior title, while a dedicated
 * pass keeps the small-company senior carve-out discoverable. These tests pin
 * the request-body contract — the exclusions, the disjointness of the two pass
 * families, the failure isolation that protects cursor advances, and that
 * with no seniority terms there is no split at all.
 */

const SENIORITY = ["senior", "sr.", "lead"];
const SPLIT: FeedFetchContext = {
  filterPolicy: { ...DATA_SCIENCE_POLICY, title: { ...DATA_SCIENCE_POLICY.title, softExclude: SENIORITY } },
  seniorityPolicy: DEFAULT_SENIORITY_POLICY,
};
const SENIOR_EXCLUDE = deriveSeniorTitleExclude(SPLIT.filterPolicy);

interface CapturedCall {
  body: Record<string, unknown>;
}

function stubSearch(respond?: (body: Record<string, unknown>, n: number) => Response) {
  const calls: CapturedCall[] = [];
  const stub = vi.fn(async (url: string, init?: RequestInit) => {
    expect(url).toBe(THEIRSTACK_SEARCH_URL);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ body });
    if (respond) return respond(body, calls.length);
    return new Response(JSON.stringify({ data: [] }), { status: 200 });
  });
  vi.stubGlobal("fetch", stub);
  return calls;
}

beforeEach(() => {
  vi.stubEnv("THEIRSTACK_API_KEY", "test-key");
  // envSchema hard-requires DATABASE_URL even for env keys validated lazily.
  vi.stubEnv("DATABASE_URL", "postgres://user:pass@localhost/test");
  resetEnvCacheForTests();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetEnvCacheForTests();
});

describe("theirstack seniority split (general vs senior small-co passes)", () => {
  it("general passes exclude seniority terms; the senior pass buys only senior titles at small companies", async () => {
    const calls = stubSearch();
    await theirstackAdapter.fetchNew(
      { titles: ["data scientist"], titleExclude: ["intern"], countryCodes: ["US"] },
      null,
      SPLIT,
    );

    // remote, hybrid, senior_remote, senior_hybrid (onsite is opt-in and off).
    expect(calls).toHaveLength(4);
    const [remote, hybrid, seniorRemote, seniorHybrid] = calls.map((c) => c.body);
    expect(SENIOR_EXCLUDE).toEqual(["senior", "sr.", "sr ", "lead"]);
    for (const general of [remote, hybrid]) {
      expect(general.job_title_or).toEqual(["data scientist"]);
      expect(general.job_title_not).toEqual(["intern", ...SENIOR_EXCLUDE]);
    }
    for (const senior of [seniorRemote, seniorHybrid]) {
      expect(senior.job_title_or).toBeUndefined();
      expect(senior.job_title_pattern_or).toEqual(["(?:\\bsenior\\b|\\bsr\\b|\\blead\\b).*(?:\\bdata\\s+scientist\\b)"]);
      // The query's own excludes still apply; the seniority terms must NOT.
      expect(senior.job_title_not).toEqual(["intern"]);
      expect(senior.max_employee_count).toBe(DEFAULT_SENIOR_SMALL_CO_MAX_EMPLOYEES);
    }
    expect(seniorRemote.remote).toBe(true);
    expect(seniorHybrid.remote).toBe(false);
  });

  it("the two pass families are disjoint: a senior-pass title always carries a general-pass exclusion", () => {
    const [pattern] = deriveSeniorSmallCoPatterns(SPLIT.filterPolicy, ["\\bdata\\s+scientist\\b"]);
    const re = new RegExp(pattern, "i");
    for (const title of ["Senior Data Scientist", "Sr. Data Scientist", "Lead Data Scientist, Ads"]) {
      expect(re.test(title), title).toBe(true);
      expect(SENIOR_EXCLUDE.some((term) => title.toLowerCase().includes(term.trim()))).toBe(true);
    }
    expect(re.test("Data Scientist")).toBe(false);
  });

  it("with no seniority terms there is no split: senior titles are bought like any other", async () => {
    const calls = stubSearch();
    await theirstackAdapter.fetchNew({ titles: ["data scientist"] }, null, {
      filterPolicy: DATA_SCIENCE_POLICY,
      seniorityPolicy: DEFAULT_SENIORITY_POLICY,
    });
    expect(calls).toHaveLength(2); // remote + hybrid
    expect("job_title_not" in calls[0].body).toBe(false);
  });

  it("with no query titleExclude, the senior pass sends no job_title_not at all", async () => {
    const calls = stubSearch();
    await theirstackAdapter.fetchNew({ titles: ["data scientist"] }, null, SPLIT);
    expect("job_title_not" in calls[2].body).toBe(false);
    expect(calls[0].body.job_title_not).toEqual(SENIOR_EXCLUDE);
  });

  it("seniorSmallCo: false turns the whole split off", async () => {
    const calls = stubSearch();
    await theirstackAdapter.fetchNew({ titles: ["data scientist"], seniorSmallCo: false }, null, SPLIT);
    expect(calls).toHaveLength(2);
    expect("job_title_not" in calls[0].body).toBe(false);
  });

  it("seniorSmallCoMaxEmployees overrides the employee ceiling", async () => {
    const calls = stubSearch();
    await theirstackAdapter.fetchNew({ titles: ["data scientist"], seniorSmallCoMaxEmployees: 50 }, null, SPLIT);
    expect(calls[2].body.max_employee_count).toBe(50);
  });

  it("uses the seniority policy's ceiling and carve-out switch", async () => {
    let calls = stubSearch();
    await theirstackAdapter.fetchNew({ titles: ["data scientist"] }, null, {
      ...SPLIT,
      seniorityPolicy: { ...DEFAULT_SENIORITY_POLICY, smallCompanyMaxEmployees: 42 },
    });
    expect(calls[2].body.max_employee_count).toBe(42);
    vi.restoreAllMocks();
    calls = stubSearch();
    await theirstackAdapter.fetchNew({ titles: ["data scientist"] }, null, {
      ...SPLIT,
      seniorityPolicy: { ...DEFAULT_SENIORITY_POLICY, smallCompanyCarveOut: false },
    });
    expect(calls).toHaveLength(2);
  });

  it("remote-only runs the remote tiers only: remote, then the senior remote carve-out", async () => {
    const calls = stubSearch();
    await theirstackAdapter.fetchNew({ titles: ["data scientist"], remoteOnly: true, onsiteBackfill: true }, null, SPLIT);
    expect(calls.map((c) => c.body.remote)).toEqual([true, true]);
    expect(calls[1].body.max_employee_count).toBe(DEFAULT_SENIOR_SMALL_CO_MAX_EMPLOYEES);
  });

  it("the targeted watchlist pass is exempt: no seniority exclusions, no senior pass", async () => {
    const calls = stubSearch();
    await theirstackAdapter.fetchNew(
      { titles: ["data scientist"], titleExclude: ["intern"], companyNames: ["Acme"] },
      null,
      SPLIT,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].body.company_name_or).toEqual(["Acme"]);
    expect(calls[0].body.job_title_not).toEqual(["intern"]);
    expect("max_employee_count" in calls[0].body).toBe(false);
  });

  it("a senior-pass failure is non-fatal and preserves the general tiers' cursor advances", async () => {
    const job = {
      id: 1,
      job_title: "Data Scientist",
      url: "https://boards.example.com/j/1",
      discovered_at: "2026-07-09T10:00:00Z",
    };
    const calls = stubSearch((_body, n) => {
      if (n === 3) return new Response("bad request", { status: 422 });
      if (n === 1) return new Response(JSON.stringify({ data: [job] }), { status: 200 });
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    });
    const { postings, nextCursor } = await theirstackAdapter.fetchNew({ titles: ["data scientist"] }, null, SPLIT);
    expect(postings).toHaveLength(1);
    const tiers = (nextCursor as { tiers: Record<string, { after: string }> }).tiers;
    expect(tiers.remote.after).toBe("2026-07-09T10:00:00Z");
    expect(calls.length).toBeGreaterThanOrEqual(3);
  });

  it("the senior pass draws on the shared budget AFTER the general passes", async () => {
    const jobs = [1, 2, 3].map((i) => ({
      id: i,
      job_title: `Data Scientist ${i}`,
      url: `https://boards.example.com/j/${i}`,
      discovered_at: "2026-07-09T10:00:00Z",
    }));
    const calls = stubSearch((_body, n) =>
      n === 1
        ? new Response(JSON.stringify({ data: jobs }), { status: 200 })
        : new Response(JSON.stringify({ data: [] }), { status: 200 }),
    );
    await theirstackAdapter.fetchNew({ titles: ["data scientist"], creditBudget: 3 }, null, SPLIT);
    expect(calls).toHaveLength(1);
  });

  it("never runs an untargeted query", async () => {
    const calls = stubSearch();
    const result = await theirstackAdapter.fetchNew({ titles: [] }, { tiers: {} }, SPLIT);
    expect(calls).toHaveLength(0);
    expect(result).toEqual({ postings: [], nextCursor: { tiers: {} } });
  });
});
