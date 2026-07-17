import { describe, expect, it } from "vitest";
import { FeedSettingsInputError, mergeEditableFeedQuery } from "./feed-settings";

describe("mergeEditableFeedQuery", () => {
  it("persists a cleared titles field instead of retaining stale titles", () => {
    expect(
      mergeEditableFeedQuery(
        { titles: ["product manager"], cursorMode: "live" },
        { titles: "" },
      ),
    ).toEqual({ titles: [], cursorMode: "live" });
  });

  it("parses all TheirStack controls that the Ops form exposes", () => {
    expect(
      mergeEditableFeedQuery(
        {},
        {
          titles: "product manager, product owner",
          titleExclude: "director\nvp",
          industryIds: "4, 6",
          creditBudget: "15",
          onsiteBackfill: "true",
        },
      ),
    ).toEqual({
      titles: ["product manager", "product owner"],
      titleExclude: ["director", "vp"],
      industryIds: [4, 6],
      creditBudget: 15,
      onsiteBackfill: true,
    });
  });

  it.each([
    [{ titles: "pm", industryIds: "4, nope" }, "industry ids"],
    [{ titles: "pm", creditBudget: "1.5" }, "credit budget"],
    [{ titles: "pm", onsiteBackfill: "maybe" }, "onsite backfill"],
  ])("rejects invalid submitted controls visibly", (input, message) => {
    expect(() => mergeEditableFeedQuery({}, input)).toThrow(FeedSettingsInputError);
    expect(() => mergeEditableFeedQuery({}, input)).toThrow(message);
  });
});
