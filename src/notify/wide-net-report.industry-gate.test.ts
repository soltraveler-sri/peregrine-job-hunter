import { describe, expect, it } from "vitest";
import { formatIndustryGateLine, formatWideNetLine, industryGateCountBodies, summarizeWideNet } from "./wide-net-report";
import { countTheirStackJobs } from "@/adapters/theirstack";

/** The weekly line counts what an industry filter on the general pass kept out, when one is configured. */
describe("the industry filter count", () => {
  const query = { titles: ["data scientist"], titleExclude: ["intern"], countryCodes: ["US"], industryIds: [4, 5] };

  it("asks the same question twice, once without the industry filter", () => {
    const bodies = industryGateCountBodies(query)!;
    expect(bodies.gated).toMatchObject({ job_title_or: ["data scientist"], industry_id_or: [4, 5], posted_at_max_age_days: 7 });
    expect(bodies.ungated).not.toHaveProperty("industry_id_or");
  });

  it("counts a deny-list too, and uses the title patterns when the pass has them", () => {
    const bodies = industryGateCountBodies({
      titles: ["data scientist"],
      titlePatterns: ["\\bdata\\s+scientist\\b"],
      industryDenyIds: [104],
    })!;
    expect(bodies.gated).toMatchObject({ job_title_pattern_or: ["\\bdata\\s+scientist\\b"], industry_id_not: [104] });
    expect(bodies.ungated).not.toHaveProperty("job_title_or");
    expect(bodies.ungated).not.toHaveProperty("industry_id_not");
  });

  it("asks nothing when no industry filter is configured", () => {
    expect(industryGateCountBodies({ ...query, industryIds: [] })).toBeNull();
    expect(industryGateCountBodies({ titles: ["x"] })).toBeNull();
  });

  it("reads as a line on the weekly report, and is left out when not configured", () => {
    expect(formatIndustryGateLine({ withGate: 40, withoutGate: 130 })).toBe(
      "industry filter kept out 90 of 130 matching remote postings on the general TheirStack pass",
    );
    expect(formatIndustryGateLine(null)).toContain("unavailable");
    const stats = summarizeWideNet([]);
    expect(formatWideNetLine(stats, 7, { withGate: 1, withoutGate: 3 })).toContain("kept out 2 of 3");
    expect(formatWideNetLine(stats, 7, undefined)).not.toContain("industry filter");
  });
});

describe("the TheirStack count", () => {
  it("counts in blurred preview first (no credit), and falls back to one billed row", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const respond = (blurOk: boolean) =>
      (async (_url: string, init: { body: string }) => {
        const body = JSON.parse(init.body);
        calls.push(body);
        if (body.blur_company_data && !blurOk) return new Response("{}", { status: 400 });
        return new Response(JSON.stringify({ metadata: { total_results: 57 }, data: [] }), { status: 200 });
      }) as unknown as typeof fetch;
    expect(await countTheirStackJobs("k", { job_title_or: ["x"] }, respond(true))).toEqual({ total: 57, credits: 0 });
    expect(calls[0]).toMatchObject({ limit: 1, include_total_results: true, blur_company_data: true });
    calls.length = 0;
    expect(await countTheirStackJobs("k", { job_title_or: ["x"] }, respond(false))).toEqual({ total: 57, credits: 1 });
    expect(calls.map((c) => c.blur_company_data)).toEqual([true, false]);
  });
});
