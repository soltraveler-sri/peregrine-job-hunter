import { describe, expect, it } from "vitest";
import { FeedSettingsInputError, mergeEditableFeedQuery } from "./feed-settings";

describe("mergeEditableFeedQuery", () => {
  it("persists a cleared titles field instead of retaining stale titles", () => {
    expect(
      mergeEditableFeedQuery({ titles: ["data scientist"], cursorMode: "live" }, { titles: "" }),
    ).toEqual({ titles: [], cursorMode: "live", managed: false });
  });

  it("parses all TheirStack controls that the Ops form exposes", () => {
    expect(
      mergeEditableFeedQuery(
        {},
        {
          titles: "data scientist, ml engineer",
          titlePatterns: "\\bdata\\s+scientist\\b\n(?:ml|machine learning)\\s+engineer",
          titleExclude: "director\nvp",
          titleExcludePatterns: "\\bintern\\b",
          industryIds: "4, 6",
          creditBudget: "15",
          onsiteBackfill: "true",
        },
      ),
    ).toEqual({
      titles: ["data scientist", "ml engineer"],
      titlePatterns: ["\\bdata\\s+scientist\\b", "(?:ml|machine learning)\\s+engineer"],
      titleExclude: ["director", "vp"],
      titleExcludePatterns: ["\\bintern\\b"],
      industryIds: [4, 6],
      creditBudget: 15,
      onsiteBackfill: true,
      managed: false,
    });
  });

  it("splits patterns on lines only, since a regex may contain a comma", () => {
    const next = mergeEditableFeedQuery({}, { titles: "x", titlePatterns: "\\d{2,3}\\s+x" });
    expect(next.titlePatterns).toEqual(["\\d{2,3}\\s+x"]);
  });

  it("regenerates the patterns when only the titles change, so a title edit is never ignored", () => {
    const current = { titles: ["data scientist"], titlePatterns: ["\\bdata\\s+scientist\\b"] };
    const next = mergeEditableFeedQuery(current, {
      titles: "data scientist, mlops engineer",
      titlePatterns: "\\bdata\\s+scientist\\b",
    });
    expect(next.titlePatterns).toEqual(["\\bdata\\s+scientist\\b", "\\bmlops\\s+engineer\\b"]);
    // The same holds when the form does not submit the patterns at all.
    expect(mergeEditableFeedQuery(current, { titles: "applied scientist" }).titlePatterns).toEqual([
      "\\bapplied\\s+scientist\\b",
    ]);
  });

  it("keeps patterns the user edited, as typed", () => {
    const current = { titles: ["data scientist"], titlePatterns: ["\\bdata\\s+scientist\\b"] };
    const next = mergeEditableFeedQuery(current, { titles: "data scientist, x", titlePatterns: "custom" });
    expect(next.titlePatterns).toEqual(["custom"]);
  });

  it("turns a managed row hand-edited when a targeting field changes, and keeps it managed otherwise", () => {
    const current = { managed: true, titles: ["data scientist"], creditBudget: 10 };
    expect(mergeEditableFeedQuery(current, { titles: "data scientist", creditBudget: "12", managed: "true" }).managed).toBe(true);
    expect(mergeEditableFeedQuery(current, { titles: "data scientist, ml engineer", managed: "true" }).managed).toBe(false);
    expect(mergeEditableFeedQuery(current, { titles: "data scientist", managed: "false" }).managed).toBe(false);
    expect(mergeEditableFeedQuery({ titles: [] }, { titles: "", managed: "true" }).managed).toBe(true);
  });

  it("accepts Remote Rocketship pages on its own host only", () => {
    expect(
      mergeEditableFeedQuery({}, { titles: "", pages: "/jobs/data-science/\nhttps://www.remoterocketship.com/jobs/ml/" }).pages,
    ).toEqual(["/jobs/data-science/", "https://www.remoterocketship.com/jobs/ml/"]);
    for (const page of [
      "https://evil.example/jobs/",
      "//evil.example/jobs/",
      "/\\evil.example/",
      "http://remoterocketship.com/jobs/",
      "https://remoterocketship.com.evil.example/",
      "https://remoterocketship.com@evil.example/",
      "jobs/data-science/",
    ]) {
      expect(() => mergeEditableFeedQuery({}, { titles: "", pages: page })).toThrow(FeedSettingsInputError);
      expect(() => mergeEditableFeedQuery({}, { titles: "", pages: page })).toThrow("is not allowed");
    }
  });

  it.each([
    [{ titles: "ds", industryIds: "4, nope" }, "industry ids"],
    [{ titles: "ds", creditBudget: "1.5" }, "credit budget"],
    [{ titles: "ds", onsiteBackfill: "maybe" }, "onsite backfill"],
    [{ titles: "ds", titlePatterns: "(unclosed" }, "title patterns"],
    [{ titles: "ds", titleExcludePatterns: "[bad" }, "exclude patterns"],
    [{ titles: "ds", managed: "sometimes" }, "targeting"],
  ])("rejects invalid submitted controls visibly", (input, message) => {
    expect(() => mergeEditableFeedQuery({}, input)).toThrow(FeedSettingsInputError);
    expect(() => mergeEditableFeedQuery({}, input)).toThrow(message);
  });
});
