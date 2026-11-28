import { describe, expect, it } from "vitest";
import {
  boardFeedQuery,
  excludePatternsFor,
  hasTitleTargeting,
  INTERNSHIP_EXCLUDE_PATTERNS,
  LEADERSHIP_EXCLUDE_PATTERNS,
  locationTargeting,
  managedFeedQuery,
  MAX_WORKDAY_SEARCH_TERMS,
  termToPattern,
  theirStackGeneralQuery,
  theirStackWatchlistQuery,
  titlePatternsFor,
  workdaySearchTerms,
} from "./targeting";
import { DEFAULT_FILTER_POLICY, type FilterPolicy } from "./types";
import { DATA_SCIENCE_POLICY } from "./testing/policies";
import { titleMatches } from "./filter";

const withTitle = (title: Partial<FilterPolicy["title"]>, base: FilterPolicy = DATA_SCIENCE_POLICY): FilterPolicy => ({
  ...base,
  title: { ...base.title, ...title },
});

describe("termToPattern", () => {
  it.each([
    ["data scientist", "\\bdata\\s+scientist\\b"],
    ["MLOps", "\\bmlops\\b"],
    ["c++", "\\bc\\+\\+"],
    ["pm,", "\\bpm,"],
    ["  ml   engineer ", "\\bml\\s+engineer\\b"],
  ])("%s -> %s", (term, pattern) => {
    expect(termToPattern(term)).toBe(pattern);
  });

  it("matches what the local title filter matches, phrase-accurately", () => {
    const re = new RegExp(termToPattern("data scientist"), "i");
    for (const title of ["Senior Data Scientist", "Data  Scientist (Remote)", "DATA SCIENTIST II"]) {
      expect(re.test(title), title).toBe(true);
      expect(titleMatches(title, "data scientist"), title).toBe(true);
    }
    expect(re.test("Scientist, Clinical Data")).toBe(false);
    expect(re.test("Big Data Scientistic")).toBe(false);
  });
});

describe("titles and excludes from the policy", () => {
  it("derives include patterns from include and contingent terms, deduped", () => {
    const policy = withTitle({ include: ["Data Scientist", "data scientist"], contingentInclude: ["analyst"] });
    expect(titlePatternsFor(policy)).toEqual(["\\bdata\\s+scientist\\b", "\\banalyst\\b"]);
  });

  it("uses corePatterns verbatim when set", () => {
    expect(titlePatternsFor(withTitle({ corePatterns: ["(?:ml|machine learning)\\s+engineer"] }))).toEqual([
      "(?:ml|machine learning)\\s+engineer",
    ]);
  });

  it("adds the neutral leadership and internship lists only when the policy asks", () => {
    const off = { ...DATA_SCIENCE_POLICY, sourcing: { ...DATA_SCIENCE_POLICY.sourcing, excludeLeadership: false, excludeInternships: false } };
    expect(excludePatternsFor(off)).toEqual(["\\bdata\\s+entry\\b"]);
    const on = excludePatternsFor(DATA_SCIENCE_POLICY);
    for (const pattern of [...LEADERSHIP_EXCLUDE_PATTERNS, ...INTERNSHIP_EXCLUDE_PATTERNS]) expect(on).toContain(pattern);
  });

  it("drops an exclude that would cancel an include at the source", () => {
    const policy = withTitle({ include: ["ml engineer"], hardExclude: ["engineer", "sales"], hardExcludePatterns: ["ml"] });
    expect(excludePatternsFor(policy)).not.toContain("\\bengineer\\b");
    expect(excludePatternsFor(policy)).not.toContain("ml");
    expect(excludePatternsFor(policy)[0]).toBe("\\bsales\\b");
  });

  it("includes the full-title and regex hard excludes", () => {
    const policy = withTitle({ hardExclude: [], hardExcludeFullTitle: ["ts/sci"], hardExcludePatterns: ["\\bmanager\\b"] });
    expect(excludePatternsFor({ ...policy, sourcing: { ...policy.sourcing, excludeLeadership: false, excludeInternships: false } })).toEqual([
      "\\bts/sci\\b",
      "\\bmanager\\b",
    ]);
  });
});

describe("locationTargeting", () => {
  it("is remote-only US for the default policy", () => {
    expect(locationTargeting(DEFAULT_FILTER_POLICY)).toEqual({ countryCodes: ["US"], remoteOnly: true });
  });

  it("buys hybrid and on-site tiers once any state or the rest of the US is acceptable", () => {
    expect(
      locationTargeting({ ...DEFAULT_FILTER_POLICY, location: { ...DEFAULT_FILTER_POLICY.location, hybridOrOnsiteStates: { NY: "soft" } } })
        .remoteOnly,
    ).toBe(false);
    expect(
      locationTargeting({ ...DEFAULT_FILTER_POLICY, location: { ...DEFAULT_FILTER_POLICY.location, otherUs: "soft" } }).remoteOnly,
    ).toBe(false);
    expect(
      locationTargeting({
        ...DEFAULT_FILTER_POLICY,
        location: { ...DEFAULT_FILTER_POLICY.location, hybridOrOnsiteStates: { NY: "ineligible" } },
      }).remoteOnly,
    ).toBe(true);
  });

  it("takes the countries from the policy", () => {
    expect(
      locationTargeting({ ...DEFAULT_FILTER_POLICY, location: { ...DEFAULT_FILTER_POLICY.location, countryCodes: ["US", "CA"] } }).countryCodes,
    ).toEqual(["US", "CA"]);
  });
});

describe("feed queries", () => {
  it("builds a managed general pass and keeps the row's spend fields", () => {
    const query = theirStackGeneralQuery(DATA_SCIENCE_POLICY, {
      titles: ["stale"],
      titleExclude: ["stale"],
      industryIds: [4],
      descriptionContainsAny: ["stale"],
      creditBudget: 9,
      maxAgeDays: 2,
      onsiteBackfill: true,
    });
    expect(query).toMatchObject({ managed: true, creditBudget: 9, maxAgeDays: 2, onsiteBackfill: true, remoteOnly: true });
    expect(query.titles).toEqual(DATA_SCIENCE_POLICY.title.include);
    expect(query.titleExclude).toEqual([]);
    expect(query).not.toHaveProperty("industryIds");
    expect(query).not.toHaveProperty("industryDenyIds");
    expect(query).not.toHaveProperty("descriptionContainsAny");
    expect(query).not.toHaveProperty("minSalaryUsd");
  });

  it("ships no industry ids and no pay floor by default", () => {
    const query = theirStackGeneralQuery(withTitle({ include: ["x"] }, DEFAULT_FILTER_POLICY));
    expect(query.industryDenyIds).toBeUndefined();
    expect(query.industryIds).toBeUndefined();
    expect(query.minSalaryUsd).toBeUndefined();
  });

  it("builds the watchlist pass with the same titles and no industry filter", () => {
    const policy = { ...DATA_SCIENCE_POLICY, sourcing: { ...DATA_SCIENCE_POLICY.sourcing, industryDenyIds: [104] } };
    const query = theirStackWatchlistQuery(policy, { titles: [], creditBudget: 10 });
    expect(query).toMatchObject({ managed: true, targetWatchlist: true, creditBudget: 10 });
    expect(query.titlePatterns).toEqual(titlePatternsFor(policy));
    expect(query.industryDenyIds).toBeUndefined();
  });

  it("builds board queries from the title net, with Remote Rocketship pages from the policy", () => {
    const pages = ["/jobs/data-science/"];
    const policy = { ...DATA_SCIENCE_POLICY, sourcing: { ...DATA_SCIENCE_POLICY.sourcing, remoteRocketshipPages: pages } };
    expect(boardFeedQuery("jobicy", policy, { titles: [], maxAgeDays: 2 })).toEqual({
      managed: true,
      titles: DATA_SCIENCE_POLICY.title.include,
      countryCodes: ["US"],
      remote: true,
      maxAgeDays: 2,
    });
    expect(boardFeedQuery("remoterocketship", policy, { titles: [] }).pages).toEqual(pages);
  });

  it("dispatches by kind and leaves unknown kinds alone", () => {
    expect(managedFeedQuery("theirstack", DATA_SCIENCE_POLICY, { titles: [], targetWatchlist: true })?.targetWatchlist).toBe(true);
    expect(managedFeedQuery("theirstack", DATA_SCIENCE_POLICY, { titles: [] })?.targetWatchlist).toBeUndefined();
    expect(managedFeedQuery("hiringcafe", DATA_SCIENCE_POLICY)?.titles).toEqual(DATA_SCIENCE_POLICY.title.include);
    expect(managedFeedQuery("somethingelse", DATA_SCIENCE_POLICY)).toBeNull();
  });

  it("asks for nothing while the policy names no titles", () => {
    const query = theirStackGeneralQuery(DEFAULT_FILTER_POLICY);
    expect(query.titles).toEqual([]);
    expect(hasTitleTargeting(query)).toBe(false);
    expect(hasTitleTargeting({ titles: [], titlePatterns: ["x"] })).toBe(true);
  });

  it("is idempotent: regenerating a managed query changes nothing", () => {
    const once = theirStackGeneralQuery(DATA_SCIENCE_POLICY, { titles: [], creditBudget: 15 });
    expect(theirStackGeneralQuery(DATA_SCIENCE_POLICY, once)).toEqual(once);
  });
});

describe("workdaySearchTerms", () => {
  it("uses the include terms, lowercased and bounded", () => {
    expect(workdaySearchTerms(withTitle({ include: ["Data Scientist", "data scientist", "MLOps"] }))).toEqual([
      "data scientist",
      "mlops",
    ]);
    const many = withTitle({ include: Array.from({ length: 30 }, (_, i) => `term ${i}`) });
    expect(workdaySearchTerms(many)).toHaveLength(MAX_WORKDAY_SEARCH_TERMS);
    expect(workdaySearchTerms(DEFAULT_FILTER_POLICY)).toEqual([]);
  });
});
