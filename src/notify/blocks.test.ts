import { describe, expect, it } from "vitest";
import {
  agencyBadge,
  statusBadges,
  trackLabel,
  buildDigestBlocks,
  buildInstantAlertBlocks,
  buildSuppressedLine,
  type DigestItem,
  type InstantAlertInput,
} from "./blocks";

const now = new Date("2026-06-11T12:00:00Z");

function input(overrides: Partial<InstantAlertInput["enrichment"]> = {}): InstantAlertInput {
  return {
    job: {
      id: "11111111-1111-1111-1111-111111111111",
      title: "Founding ML Engineer",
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
      rationale: "Early-stage ML platform, founding seat, ranking models in production.",
      flags: {},
      ...overrides,
    },
  };
}

const opts = { dashboardBaseUrl: "https://peregrine.example.com", now };

describe("agencyBadge", () => {
  it("maps the two agency flags and ignores everything else", () => {
    expect(agencyBadge({ agency: true })).toBe("🚩 agency");
    expect(agencyBadge({ likely_agency: true })).toBe("🚩 likely agency");
    expect(agencyBadge({ agency: true, likely_agency: true })).toBe("🚩 agency");
    expect(agencyBadge({ ai_native: true })).toBeNull();
    expect(agencyBadge({})).toBeNull();
  });
});

describe("buildInstantAlertBlocks", () => {
  it("builds header / context / rationale / buttons", () => {
    const message = buildInstantAlertBlocks(input(), opts);
    expect(message.text).toBe("9/10 · Founding ML Engineer @ Acme");

    const types = (message.blocks as Array<{ type: string }>).map((b) => b.type);
    expect(types).toEqual(["header", "context", "section", "actions"]);

    const json = JSON.stringify(message.blocks);
    expect(json).toContain("$150k–190k");
    expect(json).toContain("seen 12m ago");
    // No source postedAt → best-estimate freshness from firstSeenAt, marked est.
    expect(json).toContain("posted ~12m ago (est)");
    expect(json).toContain(
      "https://peregrine.example.com/jobs/11111111-1111-1111-1111-111111111111",
    );
    expect(json).toContain("Apply");
    expect(json).toContain("Open in Peregrine");
  });

  it("uses the source postedAt (no est marker) for the freshness field when present", () => {
    const withPosted = input();
    withPosted.job.postedAt = new Date("2026-06-11T09:00:00Z"); // 3h before `now`
    const json = JSON.stringify(buildInstantAlertBlocks(withPosted, opts).blocks);
    expect(json).toContain("posted 3h ago");
    expect(json).not.toContain("(est)");
  });

  it("keeps both link buttons even when unscored", () => {
    const failed = buildInstantAlertBlocks(
      input({ score: null, rationale: null, flags: {} }),
      opts,
    );
    const json = JSON.stringify(failed.blocks);
    expect(json).toContain("Open in Peregrine");
    expect(json).toContain(
      "https://peregrine.example.com/jobs/11111111-1111-1111-1111-111111111111",
    );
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
    expect(failed.text).toContain("unscored · ");
    expect(JSON.stringify(failed.blocks)).toContain("daily enrichment cap reached");
    // no rationale section, but buttons still present
    const types = (failed.blocks as Array<{ type: string }>).map((b) => b.type);
    expect(types).toEqual(["header", "context", "context", "actions"]);
  });

  it("surfaces the agency badge in the context line when flagged, without affecting the score", () => {
    const flagged = buildInstantAlertBlocks(
      input({ score: 5, rationale: "Mid-band content role.", flags: { likely_agency: true } }),
      opts,
    );
    // Score is untouched — the flag only annotates.
    expect(flagged.text).toBe("5/10 · Founding ML Engineer @ Acme");
    expect(JSON.stringify(flagged.blocks)).toContain("🚩 likely agency");
  });

  it("prefers the confident agency badge over likely_agency, and shows none when unflagged", () => {
    const confident = buildInstantAlertBlocks(
      input({ flags: { agency: true, likely_agency: true } }),
      opts,
    );
    const json = JSON.stringify(confident.blocks);
    expect(json).toContain("🚩 agency");
    expect(json).not.toContain("likely agency");
    // Default input has empty flags → no badge.
    expect(JSON.stringify(buildInstantAlertBlocks(input(), opts).blocks)).not.toContain("🚩");
  });

  it("respects Slack's header length limit", () => {
    const long = input();
    long.job.title = "Product Manager, ".repeat(20);
    const message = buildInstantAlertBlocks(long, opts);
    const header = (message.blocks as Array<{ type: string; text?: { text: string } }>)[0];
    expect(header.text!.text.length).toBeLessThanOrEqual(150);
  });
});

describe("buildDigestBlocks", () => {
  const items = [
    {
      jobId: "a",
      title: "Data Scientist",
      companyName: "X",
      score: 5,
      locationEligibility: "eligible",
      applyUrl: "https://x.example/1",
    },
    {
      jobId: "b",
      title: "ML Engineer",
      companyName: "Y",
      score: null,
      locationEligibility: "soft",
      applyUrl: "https://x.example/2",
    },
    {
      jobId: "c",
      title: "Data Scientist II",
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
    expect(body.indexOf("Data Scientist II")).toBeLessThan(body.indexOf("/jobs/a"));
    expect(body.indexOf("/jobs/a")).toBeLessThan(body.indexOf("ML Engineer"));
  });

  it("shows posted comp inline when a line has it, and omits it cleanly when absent", () => {
    const withComp = [
      { ...items[0], compMin: 80000, compMax: 100000, compCurrency: "USD" }, // score 5
      items[2], // score 6, no comp
    ];
    const body = JSON.stringify(
      buildDigestBlocks(withComp, { ...opts, timezone: "America/Chicago" }).blocks,
    );
    expect(body).toContain("$80k–100k");
    // The comp-less line renders without a stray separator artifact.
    expect(body).not.toContain("· ·");
  });

  it("includes a freshness token per line when timestamps are provided", () => {
    const withTimes = [
      {
        jobId: "a",
        title: "Data Scientist",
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

  it("shows the agency badge inline per line only for flagged items", () => {
    const withFlags = [
      { ...items[0], flags: { likely_agency: true } }, // score 5
      { ...items[2], flags: { agency: true } }, // score 6
      items[1], // unscored, no flags
    ];
    const body = JSON.stringify(
      buildDigestBlocks(withFlags, { ...opts, timezone: "America/Chicago" }).blocks,
    );
    expect(body).toContain("🚩 likely agency");
    expect(body).toContain("🚩 agency");
    // The unflagged line carries no badge.
    const noFlags = JSON.stringify(buildDigestBlocks(items, { ...opts, timezone: "America/Chicago" }).blocks);
    expect(noFlags).not.toContain("🚩");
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

describe("suppressed line", () => {
  const base = "https://peregrine.example";

  it("says nothing when nothing was suppressed", () => {
    expect(buildSuppressedLine({ total: 0, byReason: [] }, base)).toBeNull();
  });

  it("names the reasons and links somewhere the rejects can be read", () => {
    const line = buildSuppressedLine(
      {
        total: 41,
        byReason: [
          { reason: "org type agency", count: 22 },
          { reason: "owns a metric: sourced pipeline", count: 9 },
          { reason: "director-plus scope", count: 6 },
          { reason: "not US eligible", count: 4 },
        ],
      },
      base,
    )!;
    expect(line).toContain("41 suppressed");
    expect(line).toContain("22 org type agency");
    expect(line).toContain("4 not US eligible");
    expect(line).toContain(`${base}/intercepts?route=none`);
  });

  it("folds a long tail into one other bucket rather than listing everything", () => {
    const byReason = Array.from({ length: 9 }, (_, i) => ({ reason: `reason ${i}`, count: 2 }));
    const line = buildSuppressedLine({ total: 18, byReason }, base)!;
    expect(line).toContain("8 other");
    expect(line).not.toContain("reason 8");
  });

  it("appends a context block to the digest when something was suppressed", () => {
    const message = buildDigestBlocks([digestItem({})], {
      dashboardBaseUrl: base,
      timezone: "America/New_York",
      suppressed: { total: 3, byReason: [{ reason: "blocked employer", count: 3 }] },
    });
    const context = message.blocks.filter(
      (block) => (block as { type?: string }).type === "context",
    );
    expect(context).toHaveLength(1);
    expect(JSON.stringify(context)).toContain("3 suppressed");
  });

  it("appends nothing when the digest has no suppressed summary", () => {
    const message = buildDigestBlocks([digestItem({})], {
      dashboardBaseUrl: base,
      timezone: "America/New_York",
    });
    expect(
      message.blocks.filter((block) => (block as { type?: string }).type === "context"),
    ).toHaveLength(0);
  });
});

describe("digest cap reason", () => {
  const base = "https://peregrine.example";

  it("says why a mid-band line is mid-band", () => {
    const message = buildDigestBlocks(
      [digestItem({ score: 4, modelScore: 8, capReason: "hybrid or on-site" })],
      { dashboardBaseUrl: base, timezone: "America/New_York" },
    );
    expect(JSON.stringify(message.blocks)).toContain("capped: hybrid or on-site");
  });

  it("stays quiet when the policy did not move the score", () => {
    const message = buildDigestBlocks(
      [digestItem({ score: 8, modelScore: 8, capReason: null })],
      { dashboardBaseUrl: base, timezone: "America/New_York" },
    );
    expect(JSON.stringify(message.blocks)).not.toContain("capped");
  });

  it("stays quiet when no model score is stored", () => {
    const message = buildDigestBlocks([digestItem({ score: 6 })], {
      dashboardBaseUrl: base,
      timezone: "America/New_York",
    });
    expect(JSON.stringify(message.blocks)).not.toContain("capped");
  });
});

function digestItem(overrides: Partial<DigestItem>): DigestItem {
  return {
    jobId: "11111111-1111-1111-1111-111111111111",
    title: "Senior Data Scientist",
    companyName: "Acme",
    score: 6,
    locationEligibility: "eligible",
    applyUrl: "https://boards.greenhouse.io/acme/jobs/1",
    firstSeenAt: new Date("2026-09-09T12:00:00Z"),
    ...overrides,
  };
}

describe("formatComp with a pay period", () => {
  it("shows an hourly range with its unit instead of rounding it to $0k", async () => {
    const { formatComp } = await import("./blocks");
    expect(formatComp(35, 40, "USD", "hour")).toBe("$35–40/hr");
    expect(formatComp(70.07, 77.85, "USD", "hour")).toBe("$70.07–77.85/hr");
    expect(formatComp(4000, null, "USD", "month")).toBe("$4000/mo");
  });

  it("keeps annual pay in thousands, with or without a stated period", async () => {
    const { formatComp } = await import("./blocks");
    expect(formatComp(90000, 110000, "USD", "year")).toBe("$90k–110k");
    expect(formatComp(90000, 110000, "USD")).toBe("$90k–110k");
  });
});

describe("track badges and digest grouping", () => {
  const base = { dashboardBaseUrl: "https://peregrine.example", timezone: "America/New_York" };
  const tracks = [
    { id: "applied-ml", name: "Applied ML", priority: 1, enabled: true },
    { id: "contract", name: "Contract", priority: 2, enabled: true },
    { id: "off", name: "Off", priority: 3, enabled: false },
  ];

  it("shows the track label only when the gate policy emitted one (more than one enabled track)", () => {
    expect(trackLabel({ "track:main": true })).toBeNull();
    expect(trackLabel({ "track:contract": true, "track_label:Contract": true })).toBe("Contract");
    const alert = buildInstantAlertBlocks(input({ flags: { "track_label:Contract": true } }), opts);
    expect(alert.text.startsWith("Contract · 9/10")).toBe(true);
    const single = buildInstantAlertBlocks(input({ flags: { "track:main": true } }), opts);
    expect(single.text.startsWith("9/10")).toBe(true);
    expect(statusBadges({ "contract-or-temp": true, confirmed_on_board: true })).toEqual(["✅ confirmed on board", "⏱ contract"]);
  });

  it("groups lines under each enabled track by priority, with unknown tracks last", () => {
    const message = buildDigestBlocks(
      [
        digestItem({ jobId: "1", title: "Contract role", track: "contract", score: 9 }),
        digestItem({ jobId: "2", title: "ML role", track: "applied-ml", score: 5 }),
        digestItem({ jobId: "3", title: "Stray role", track: "none", score: 5 }),
      ],
      { ...base, tracks },
    );
    const text = JSON.stringify(message.blocks);
    expect(text.indexOf("*Applied ML*")).toBeLessThan(text.indexOf("*Contract*"));
    expect(text.indexOf("*Contract*")).toBeLessThan(text.indexOf("*Other*"));
    expect(text.indexOf("ML role")).toBeLessThan(text.indexOf("Contract role"));
  });

  it("prints one ungrouped list with a single enabled track", () => {
    const message = buildDigestBlocks([digestItem({ track: "main" })], {
      ...base,
      tracks: [{ id: "main", name: "Main", priority: 1, enabled: true }],
    });
    expect(JSON.stringify(message.blocks)).not.toContain("*Main*");
  });
});
