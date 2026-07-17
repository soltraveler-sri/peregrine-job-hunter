import { describe, expect, it } from "vitest";
import { buildDigestBlocks, buildInstantAlertBlocks, type InstantAlertInput } from "./blocks";

const now = new Date("2026-06-11T12:00:00Z");

function input(overrides: Partial<InstantAlertInput["enrichment"]> = {}): InstantAlertInput {
  return {
    job: {
      id: "11111111-1111-1111-1111-111111111111",
      title: "Founding Product Manager",
      applyUrl: "https://jobs.ashbyhq.com/acme/123",
      source: "ashby",
      workplaceType: "remote",
      locationEligibility: "eligible",
      compMin: 150000,
      compMax: 190000,
      compCurrency: "USD",
      firstSeenAt: new Date("2026-06-11T11:48:00Z"),
    },
    companyName: "Acme",
    enrichment: {
      score: 9,
      rationale: "Early-stage AI devtool, founding seat, customer-signal core loop.",
      flags: {},
      ...overrides,
    },
  };
}

const opts = { dashboardBaseUrl: "https://peregrine-beta.vercel.app", now };

describe("buildInstantAlertBlocks (§9)", () => {
  it("builds header / context / rationale / buttons", () => {
    const message = buildInstantAlertBlocks(input(), opts);
    expect(message.text).toBe("9/10 — Founding Product Manager @ Acme");

    const types = (message.blocks as Array<{ type: string }>).map((b) => b.type);
    expect(types).toEqual(["header", "context", "section", "actions"]);

    const json = JSON.stringify(message.blocks);
    expect(json).toContain("$150k–190k");
    expect(json).toContain("seen 12m ago");
    // No source postedAt → best-estimate freshness from firstSeenAt, marked est.
    expect(json).toContain("posted ~12m ago (est)");
    expect(json).toContain(
      "https://peregrine-beta.vercel.app/jobs/11111111-1111-1111-1111-111111111111",
    );
    expect(json).toContain("Apply");
    expect(json).toContain("Open in Peregrine");
    // The draft-letter deep link always points into the Letter Workspace.
    expect(json).toContain("Draft letter");
    expect(json).toContain("/letters?job=11111111-1111-1111-1111-111111111111");
  });

  it("uses the source postedAt (no est marker) for the freshness field when present", () => {
    const withPosted = input();
    withPosted.job.postedAt = new Date("2026-06-11T09:00:00Z"); // 3h before `now`
    const json = JSON.stringify(buildInstantAlertBlocks(withPosted, opts).blocks);
    expect(json).toContain("posted 3h ago");
    expect(json).not.toContain("(est)");
  });

  it("includes the Draft letter workspace link even when unscored", () => {
    const failed = buildInstantAlertBlocks(
      input({ score: null, rationale: null, flags: {} }),
      opts,
    );
    const json = JSON.stringify(failed.blocks);
    expect(json).toContain("Draft letter");
    expect(json).toContain("/letters?job=11111111-1111-1111-1111-111111111111");
  });

  it("degrades gracefully without comp and without enrichment", () => {
    const noComp = input();
    noComp.job.compMin = null;
    noComp.job.compMax = null;
    expect(JSON.stringify(buildInstantAlertBlocks(noComp, opts).blocks)).not.toContain("k–");

    const failed = buildInstantAlertBlocks(
      input({
        score: null,
        rationale: null,
        flags: { cap_exceeded: true },
      }),
      opts,
    );
    expect(failed.text).toContain("— —");
    expect(JSON.stringify(failed.blocks)).toContain("daily enrichment cap reached");
    // no rationale section, but buttons still present
    const types = (failed.blocks as Array<{ type: string }>).map((b) => b.type);
    expect(types).toEqual(["header", "context", "context", "actions"]);
  });

  it("respects Slack's header length limit", () => {
    const long = input();
    long.job.title = "Product Manager, ".repeat(20);
    const message = buildInstantAlertBlocks(long, opts);
    const header = (message.blocks as Array<{ type: string; text?: { text: string } }>)[0];
    expect(header.text!.text.length).toBeLessThanOrEqual(150);
  });
});

describe("buildDigestBlocks (§9)", () => {
  const items = [
    {
      jobId: "a",
      title: "PM",
      companyName: "X",
      score: 5,
      locationEligibility: "eligible",
      applyUrl: "https://x.example/1",
    },
    {
      jobId: "b",
      title: "APM",
      companyName: "Y",
      score: null,
      locationEligibility: "soft",
      applyUrl: "https://x.example/2",
    },
    {
      jobId: "c",
      title: "PM II",
      companyName: "Z",
      score: 6,
      locationEligibility: "eligible",
      applyUrl: "https://x.example/3",
    },
  ];

  it("groups by score descending with unscored last", () => {
    const message = buildDigestBlocks(items, { ...opts, timezone: "America/Chicago" });
    const body = JSON.stringify(message.blocks);
    expect(message.text).toContain("3 roles");
    expect(body.indexOf("PM II")).toBeLessThan(body.indexOf("/jobs/a"));
    expect(body.indexOf("/jobs/a")).toBeLessThan(body.indexOf("APM"));
  });

  it("includes a freshness token per line when timestamps are provided", () => {
    const withTimes = [
      {
        jobId: "a",
        title: "PM",
        companyName: "X",
        score: 5,
        locationEligibility: "eligible",
        applyUrl: "https://x.example/1",
        postedAt: new Date("2026-06-11T09:00:00Z"), // 3h before `now`
        firstSeenAt: new Date("2026-06-11T11:50:00Z"),
      },
    ];
    const body = JSON.stringify(
      buildDigestBlocks(withTimes, { ...opts, timezone: "America/Chicago" }).blocks,
    );
    expect(body).toContain("posted 3h ago");
  });

  it("chunks long digests into multiple sections under the limit", () => {
    const many = Array.from({ length: 120 }, (_, i) => ({
      jobId: `job-${i}`,
      title: `Product Manager ${i} — long descriptive title for chunking`,
      companyName: "Chunk Co",
      score: (i % 10) + 1,
      locationEligibility: "eligible",
      applyUrl: `https://x.example/${i}`,
    }));
    const message = buildDigestBlocks(many, { ...opts, timezone: "America/Chicago" });
    const sections = (
      message.blocks as Array<{ type: string; text?: { text: string } }>
    ).filter((b) => b.type === "section");
    expect(sections.length).toBeGreaterThan(1);
    for (const section of sections) {
      expect(section.text!.text.length).toBeLessThanOrEqual(3000);
    }
  });
});
