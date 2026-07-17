import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetEnvCacheForTests } from "@/env";
import { DEFAULT_FILTER_POLICY, DEFAULT_SENIORITY_POLICY } from "@/core/types";
import {
  theirstackAdapter,
  THEIRSTACK_SEARCH_URL,
  SENIOR_TITLE_EXCLUDE,
  SENIOR_SMALL_CO_TITLES,
  DEFAULT_SENIOR_SMALL_CO_MAX_EMPLOYEES,
} from "./theirstack";

/**
 * Seniority split at the fetch: general
 * discovery passes must never pay a credit for a senior/lead title, while a
 * dedicated pass keeps the small-company senior carve-out discoverable. These
 * tests pin the request-body contract — the exclusions, the disjointness of the
 * two pass families, and the failure isolation that protects cursor advances.
 */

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
  it("general passes exclude senior terms; the senior pass fetches only senior titles at small companies", async () => {
    const calls = stubSearch();

    await theirstackAdapter.fetchNew(
      { titles: ["product"], titleExclude: ["marketing", "designer"], countryCodes: ["US"] },
      null,
    );

    // remote, hybrid, senior_remote, senior_hybrid (onsite is opt-in and off).
    expect(calls).toHaveLength(4);
    const [remote, hybrid, seniorRemote, seniorHybrid] = calls.map((c) => c.body);

    for (const general of [remote, hybrid]) {
      expect(general.job_title_or).toEqual(["product"]);
      expect(general.job_title_not).toEqual(["marketing", "designer", ...SENIOR_TITLE_EXCLUDE]);
    }

    for (const senior of [seniorRemote, seniorHybrid]) {
      expect(senior.job_title_or).toEqual(SENIOR_SMALL_CO_TITLES);
      // The query's own excludes still apply; the senior terms must NOT.
      expect(senior.job_title_not).toEqual(["marketing", "designer"]);
      expect(senior.max_employee_count).toBe(DEFAULT_SENIOR_SMALL_CO_MAX_EMPLOYEES);
    }
    expect(seniorRemote.remote).toBe(true);
    expect(seniorHybrid.remote).toBe(false);
  });

  it("the two pass families are disjoint: every senior-pass title contains a general-pass exclusion", () => {
    for (const title of SENIOR_SMALL_CO_TITLES) {
      expect(SENIOR_TITLE_EXCLUDE.some((term) => title.includes(term))).toBe(true);
    }
  });

  it("with no query titleExclude, the senior pass sends no job_title_not at all", async () => {
    const calls = stubSearch();
    await theirstackAdapter.fetchNew({ titles: ["product"] }, null);

    const senior = calls[2].body;
    expect("job_title_not" in senior).toBe(false);
    // General passes still exclude the senior terms.
    expect(calls[0].body.job_title_not).toEqual(SENIOR_TITLE_EXCLUDE);
  });

  it("seniorSmallCo: false disables the senior pass (general exclusions remain)", async () => {
    const calls = stubSearch();
    await theirstackAdapter.fetchNew({ titles: ["product"], seniorSmallCo: false }, null);

    expect(calls).toHaveLength(2); // remote + hybrid only
    expect(calls[0].body.job_title_not).toEqual(SENIOR_TITLE_EXCLUDE);
  });

  it("seniorSmallCoMaxEmployees overrides the employee ceiling", async () => {
    const calls = stubSearch();
    await theirstackAdapter.fetchNew(
      { titles: ["product"], seniorSmallCoMaxEmployees: 50 },
      null,
    );
    expect(calls[2].body.max_employee_count).toBe(50);
  });

  it("derives exclusions, senior searches, and employee ceiling from loaded policies", async () => {
    const calls = stubSearch();
    await theirstackAdapter.fetchNew({ titles: ["product"] }, null, {
      filterPolicy: {
        ...DEFAULT_FILTER_POLICY,
        title: { ...DEFAULT_FILTER_POLICY.title, softExclude: ["executive"] },
      },
      seniorityPolicy: {
        ...DEFAULT_SENIORITY_POLICY,
        smallCompanyMaxEmployees: 42,
      },
    });

    expect(calls[0].body.job_title_not).toEqual(["executive"]);
    expect(calls[2].body.job_title_or).toEqual(["executive product", "product executive"]);
    expect(calls[2].body.max_employee_count).toBe(42);
  });

  it("uses the loaded policy to disable the small-company pass by default", async () => {
    const calls = stubSearch();
    await theirstackAdapter.fetchNew({ titles: ["product"] }, null, {
      filterPolicy: DEFAULT_FILTER_POLICY,
      seniorityPolicy: {
        ...DEFAULT_SENIORITY_POLICY,
        smallCompanyCarveOut: false,
      },
    });

    expect(calls).toHaveLength(2);
  });

  it("the targeted watchlist pass is exempt: no senior exclusions, no senior pass", async () => {
    const calls = stubSearch();
    await theirstackAdapter.fetchNew(
      { titles: ["product manager"], titleExclude: ["marketing"], companyNames: ["Acme"] },
      null,
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].body.company_name_or).toEqual(["Acme"]);
    expect(calls[0].body.job_title_not).toEqual(["marketing"]); // untouched
    expect("max_employee_count" in calls[0].body).toBe(false);
  });

  it("a senior-pass failure is non-fatal and preserves the general tiers' cursor advances", async () => {
    const job = {
      id: 1,
      job_title: "Product Manager",
      url: "https://boards.example.com/j/1",
      discovered_at: "2026-07-09T10:00:00Z",
    };
    const calls = stubSearch((body, n) => {
      // Call 3 = senior_remote → fail it (e.g. an API change around the param).
      if (n === 3) return new Response("bad request", { status: 422 });
      if (n === 1) return new Response(JSON.stringify({ data: [job] }), { status: 200 });
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    });

    const { postings, nextCursor } = await theirstackAdapter.fetchNew(
      { titles: ["product"] },
      null,
    );

    expect(postings).toHaveLength(1); // the general result survived
    const tiers = (nextCursor as { tiers: Record<string, { after: string }> }).tiers;
    expect(tiers.remote.after).toBe("2026-07-09T10:00:00Z"); // cursor advance kept
    expect(calls.length).toBeGreaterThanOrEqual(3);
  });

  it("the senior pass draws on the shared budget AFTER the general passes", async () => {
    // Budget 3, general remote returns 3 jobs → budget exhausted → senior pass
    // never fires (sub-senior discovery outranks the carve-out for credits).
    const jobs = [1, 2, 3].map((i) => ({
      id: i,
      job_title: `Product Manager ${i}`,
      url: `https://boards.example.com/j/${i}`,
      discovered_at: "2026-07-09T10:00:00Z",
    }));
    const calls = stubSearch((body, n) =>
      n === 1
        ? new Response(JSON.stringify({ data: jobs }), { status: 200 })
        : new Response(JSON.stringify({ data: [] }), { status: 200 }),
    );

    await theirstackAdapter.fetchNew({ titles: ["product"], creditBudget: 3 }, null);
    // remote spends everything; hybrid/senior tiers are skipped (budget <= 0).
    expect(calls).toHaveLength(1);
  });
});
