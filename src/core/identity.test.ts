import { describe, expect, it } from "vitest";
import {
  companyKeyCandidates,
  DEFAULT_COMPANY_BLOCKLIST,
  EMPLOYER_TYPE_PATTERNS,
  endClientName,
  isBlockedCompany,
  blockedCompanyReason,
  normalizeCompanyName,
  normalizeReqTitle,
  requisitionKey,
  strictCompanyKey,
  companyDomainKey,
  staffingPlacementNote,
  type CompanyBlocklist,
} from "./identity";

describe("company domain keys", () => {
  it("reduces a URL to its registrable domain", () => {
    expect(companyDomainKey("https://careers.veeva.com/jobs")).toBe("veeva.com");
    expect(companyDomainKey("veeva.com")).toBe("veeva.com");
  });

  it("refuses hosting platforms, ATS vendors and aggregators", () => {
    for (const url of [
      "https://ats.rippling.com/acme-opportunities/jobs/1",
      "https://boards.greenhouse.io/acme",
      "https://acme.notion.site/careers",
      "https://www.linkedin.com/jobs/view/1",
    ]) {
      expect(companyDomainKey(url), url).toBeNull();
    }
  });

  it("keeps different country domains distinct", () => {
    expect(companyDomainKey("https://acme.co.uk")).not.toBe(companyDomainKey("https://acme.com"));
  });

  it("tolerates junk", () => {
    expect(companyDomainKey(null)).toBeNull();
    expect(companyDomainKey("not a url")).toBeNull();
  });
});

describe("company name normalization", () => {
  it("matches a watchlist name to the longer form a feed reports", () => {
    const pairs: Array<[string, string]> = [
      ["Arctic Wolf", "Arctic Wolf Networks"],
      ["Veeva", "Veeva Systems"],
      ["Kizen", "KIZEN Technologies, Inc."],
      ["Demandbase", "Demandbase, Inc."],
      ["Northwind", "Northwind, LLC"],
      ["IRIS Software", "IRIS Software Group"],
    ];
    for (const [watchlist, feed] of pairs) {
      expect(normalizeCompanyName(feed), `${feed} should resolve to ${watchlist}`).toBe(
        normalizeCompanyName(watchlist),
      );
    }
  });

  it("keeps genuinely different employers apart", () => {
    const distinct: Array<[string, string]> = [
      ["Upwork", "Upwork Media"],
      ["Haystack", "Haystack News"],
      ["Otter", "Otterbox"],
      ["Ping Identity", "Ping"],
    ];
    for (const [a, b] of distinct) {
      expect(normalizeCompanyName(a), `${a} vs ${b}`).not.toBe(normalizeCompanyName(b));
    }
  });

  it("documents the collision the loose key cannot avoid, and the domain that resolves it", () => {
    // "Mercury Systems", a defense contractor, onto the fintech "Mercury" is
    // the same string operation as "Veeva Systems" onto "Veeva", and the
    // wrong answer. No normalizer can separate them, which is why company
    // resolution tries the domain first.
    expect(normalizeCompanyName("Mercury Systems")).toBe(normalizeCompanyName("Mercury"));
    expect(companyDomainKey("https://www.mrcy.com")).not.toBe(companyDomainKey("https://mercury.com/careers"));
  });

  it("never strips a name down to nothing", () => {
    for (const name of ["Co", "Group", "Systems", "Networks", "The Company"]) {
      expect(normalizeCompanyName(name).length).toBeGreaterThan(0);
    }
    expect(normalizeCompanyName("The Lockwood Group")).toBe("thelockwood");
  });

  it("offers the strict key first so an exact match wins over a loose one", () => {
    expect(companyKeyCandidates("Veeva Systems")).toEqual(["veevasystems", "veeva"]);
    expect(companyKeyCandidates("Veeva")).toEqual(["veeva"]);
  });

  it("drops parentheticals and anything after a comma", () => {
    expect(normalizeCompanyName("Acme (formerly Widgets), Inc.")).toBe("acme");
  });

  it("keeps the strict key strict", () => {
    expect(strictCompanyKey("Arctic Wolf Networks")).toBe("arcticwolfnetworks");
    expect(strictCompanyKey("Acme Inc.")).toBe("acme");
  });
});

describe("requisition identity", () => {
  it("collapses the per-city variants one employer posted many times", () => {
    const cities = ["Phoenix", "Chicago", "Austin", "Denver", "Miami"];
    const keys = cities.map((city) => requisitionKey("Northwind Analytics", `Data Analyst (${city})`));
    expect(new Set(keys).size).toBe(1);
  });

  it("collapses one requisition listed under differing title decorations", () => {
    const variants = [
      "Senior Data Scientist",
      "Senior Data Scientist - Remote",
      "Senior Data Scientist (Remote, US)",
      "Senior Data Scientist | Ping Identity",
      "Senior Data Scientist [Full-Time]",
    ];
    const keys = variants.map((title) => requisitionKey("Ping Identity", title));
    expect(new Set(keys).size).toBe(1);
  });

  it("keeps genuinely different seats apart at one employer", () => {
    expect(requisitionKey("Ping Identity", "Senior Data Scientist")).not.toBe(
      requisitionKey("Ping Identity", "Data Scientist"),
    );
  });

  it("keeps the same title at different employers apart", () => {
    expect(requisitionKey("Acme", "Data Analyst")).not.toBe(requisitionKey("Globex", "Data Analyst"));
  });

  it("returns an empty key when there is nothing to key on", () => {
    expect(requisitionKey("", "Data Analyst")).toBe("");
    expect(requisitionKey("Acme", "(Remote)")).toBe("");
  });

  it("strips employment-type and location noise from a title", () => {
    expect(normalizeReqTitle("ML Engineer (Part-Time, Remote US)")).toBe("ml engineer");
  });

  it("keeps a qualifier that names part of the position", () => {
    expect(requisitionKey("Veeva", "Senior Data Scientist - Search")).not.toBe(
      requisitionKey("Veeva", "Senior Data Scientist - Ads"),
    );
  });

  it.each([
    "Data Analyst - Phoenix, AZ",
    "Data Analyst - Tampa",
    "Data Analyst - Remote - US",
    "Data Analyst | Remote",
    "Data Analyst (Remote) - REQ-12345",
    "[Internal] Data Analyst",
  ])("reduces %s to the bare position", (title) => {
    expect(normalizeReqTitle(title)).toBe("data analyst");
  });

  it("drops a trailing segment that is only the employer's name", () => {
    expect(requisitionKey("Ping Identity", "Senior Data Scientist | Ping Identity")).toBe(
      requisitionKey("Ping Identity", "Senior Data Scientist"),
    );
  });
});

describe("contingent bucket in the requisition key", () => {
  it("keys a typed board copy and an untyped aggregator mirror of the same text identically", () => {
    const body = "<p>Model evaluation for our platform, full-time.</p>";
    const board = requisitionKey("Veeva", "Applied Scientist", { employmentType: "full_time", descriptionHtml: body });
    const mirror = requisitionKey("Veeva Systems", "Applied Scientist", { employmentType: "unknown", descriptionHtml: body });
    expect(board).toBe("veeva::applied-scientist");
    expect(mirror).toBe(board);
  });

  it("keeps a contract req and a full-time req with one title apart, from the posting's own evidence", () => {
    const fullTime = requisitionKey("Acme", "Data Analyst", { descriptionHtml: "<p>Join our analytics team.</p>" });
    const contract = requisitionKey("Acme", "Data Analyst (Contract)", { descriptionHtml: "<p>Join our analytics team.</p>" });
    const partTime = requisitionKey("Acme", "Data Analyst", { descriptionHtml: "<p>20 hours per week.</p>" });
    expect(fullTime).toBe("acme::data-analyst");
    expect(contract).toBe("acme::data-analyst::ct");
    expect(partTime).toBe("acme::data-analyst::ct");
  });

  it("ignores the adapter's employment type, which only some sources fill", () => {
    expect(requisitionKey("Acme", "Data Analyst", { employmentType: "contract", descriptionHtml: "" })).toBe(
      requisitionKey("Acme", "Data Analyst", { employmentType: "unknown", descriptionHtml: "" }),
    );
  });
});

describe("staffing intermediaries", () => {
  it("stands down for a large general staffing firm, whose name is not the employer", () => {
    for (const firm of ["Robert Half", "TEKsystems", "Kforce", "Randstad", "Insight Global"]) {
      expect(requisitionKey(firm, "Data Analyst"), firm).toBe("");
    }
    expect(requisitionKey("Veeva", "Data Analyst")).not.toBe("");
  });

  it("keys a staffing req on the named end client, else its own number, else pay and hours", () => {
    const native = requisitionKey("Robert Half", "Data Analyst", {
      descriptionHtml: "<p>Our client, Salesforce, is looking for a data analyst.</p>",
    });
    const mirror = requisitionKey("Robert Half", "Data Analyst [RH-17756]", {
      descriptionHtml: "<p>Our client, Salesforce, is looking for a data analyst.</p>",
    });
    expect(native).toBe("roberthalf::data-analyst::client-salesforce");
    expect(mirror).toBe(native);
    expect(requisitionKey("Kforce", "Data Analyst [KF-17075]")).toBe("kforce::req-kf-17075");
    expect(
      requisitionKey("Robert Half", "Data Analyst", {
        compMin: 35,
        compMax: 40,
        descriptionHtml: "20-30 hours per week",
      }),
    ).toBe("roberthalf::data-analyst::ct::pay-35-40::hrs-20-30");
    expect(requisitionKey("Robert Half", "Data Analyst", { compMin: 35, compMax: 40 })).toBe("");
  });

  it("keeps two clients' identical titles apart", () => {
    const a = requisitionKey("Robert Half", "Data Analyst", { descriptionHtml: "<p>Our client, Acme Corp, needs...</p>" });
    const b = requisitionKey("Robert Half", "Data Analyst", { descriptionHtml: "<p>Our client, Globex, needs...</p>" });
    expect(a).not.toBe(b);
  });

  it("records a neutral staffing note so the model classifies the organisation from the posting", () => {
    const note = staffingPlacementNote("Robert Half")!;
    expect(note).toContain("end client");
    expect(note).toContain("staffing_single_client");
    // Remote Rocketship reports the real employer, so it is not an intermediary.
    expect(staffingPlacementNote("Remote Rocketship")).toBeNull();
    expect(staffingPlacementNote("Veeva")).toBeNull();
  });

  it("never puts a staffing firm on the default blocklist", () => {
    for (const firm of ["Robert Half", "TEKsystems", "Kforce", "Randstad"]) {
      expect(isBlockedCompany({ name: firm }, DEFAULT_COMPANY_BLOCKLIST), firm).toBe(false);
    }
  });
});

describe("endClientName", () => {
  it.each([
    ["<p>Our client, Salesforce, is hiring.</p>", "salesforce"],
    ["<p>On behalf of our client Acme Corp we are seeking</p>", "acme"],
    ["<p>Client: Wells Fargo</p>", "wellsfargo"],
  ])("reads a named client from %s", (body, expected) => {
    expect(endClientName(body)).toBe(expected);
  });

  it.each([
    "<p>Our client, a global technology leader, is hiring.</p>",
    "<p>Our client is a Fortune 500 insurer.</p>",
    "<p>Work closely with clients across the business.</p>",
    "",
  ])("finds no client in %s", (body) => {
    expect(endClientName(body)).toBeNull();
  });
});

describe("default company blocklist", () => {
  it("blocks the obvious gig marketplaces, by name and by domain", () => {
    for (const name of ["Upwork", "Upwork, Inc.", "Fiverr", "Toptal", "Freelancer", "Jobgether"]) {
      expect(isBlockedCompany({ name }, DEFAULT_COMPANY_BLOCKLIST), name).toBe(true);
    }
    expect(isBlockedCompany({ name: "Confidential", website: "https://hire.upwork.com" }, DEFAULT_COMPANY_BLOCKLIST)).toBe(true);
    expect(isBlockedCompany({ name: "Braintrust", website: "https://www.usebraintrust.com" }, DEFAULT_COMPANY_BLOCKLIST)).toBe(true);
  });

  it("blocks only non-employers: no agencies, consultancies or employer types by default", () => {
    expect(EMPLOYER_TYPE_PATTERNS).toEqual([]);
    for (const name of [
      "Deloitte",
      "Accenture",
      "State of Arizona",
      "University of Wisconsin-Oshkosh",
      "Humana",
      "Braintrust",
      "Crossover Health",
    ]) {
      expect(blockedCompanyReason({ name }, DEFAULT_COMPANY_BLOCKLIST), name).toBeNull();
    }
  });

  it("does not block real employers with near-miss names", () => {
    for (const name of ["Upwork Media LLC", "Fiverr-adjacent Studio", "Dropbox", "G2"]) {
      expect(isBlockedCompany({ name }, DEFAULT_COMPANY_BLOCKLIST), name).toBe(false);
    }
    expect(isBlockedCompany({ name: "Acme", website: "https://notupwork.com" }, DEFAULT_COMPANY_BLOCKLIST)).toBe(false);
    expect(isBlockedCompany({ name: "Braintrust", website: "https://braintrust.dev" }, DEFAULT_COMPANY_BLOCKLIST)).toBe(false);
  });

  it("tolerates an unparseable website", () => {
    expect(isBlockedCompany({ name: "Acme", website: "not a url" }, DEFAULT_COMPANY_BLOCKLIST)).toBe(false);
  });
});

describe("a user blocklist", () => {
  const blocklist: CompanyBlocklist = {
    names: ["Acme Staffing"],
    domains: ["acme-staffing.example"],
    patterns: [
      { pattern: "\\buniversity\\b", reason: "university" },
      { pattern: "^(?:the )?(?:state|county|city) of\\b", reason: "government" },
    ],
  };

  it("blocks by name, by a tagline-stripped name, by domain and by employer-type pattern", () => {
    expect(blockedCompanyReason({ name: "Acme Staffing" }, blocklist)).toBe("blocked employer");
    expect(blockedCompanyReason({ name: "Acme Staffing | Talent Fast" }, blocklist)).toBe("blocked employer");
    expect(blockedCompanyReason({ name: "Other", website: "https://jobs.acme-staffing.example" }, blocklist)).toBe(
      "blocked employer",
    );
    expect(blockedCompanyReason({ name: "University of Wisconsin-Oshkosh" }, blocklist)).toBe("university");
    expect(blockedCompanyReason({ name: "CITY OF MISSOULA" }, blocklist)).toBe("government");
    expect(blockedCompanyReason({ name: "College Ave" }, blocklist)).toBeNull();
  });

  it("is data: an empty blocklist blocks nothing", () => {
    expect(isBlockedCompany({ name: "Upwork" }, { names: [], domains: [], patterns: [] })).toBe(false);
  });

  it("survives an invalid user-edited pattern", () => {
    const broken = { names: [], domains: [], patterns: [{ pattern: "(", reason: "broken" }] };
    expect(blockedCompanyReason({ name: "Acme" }, broken)).toBeNull();
  });
});
