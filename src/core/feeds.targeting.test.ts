import { describe, expect, it, vi } from "vitest";

vi.mock("@/db/client", () => ({ getDb: () => ({}) }));

import {
  effectiveFeedQuery,
  FEED_SEEDS,
  feedSkipReason,
  planFeedSync,
  seedQuery,
  THEIRSTACK_GENERAL_DISPLAY_NAME,
  REMOTE_ROCKETSHIP_DISPLAY_NAME,
} from "./feeds";
import type { FeedQuery } from "@/adapters/types";
import { DEFAULT_FILTER_POLICY } from "./types";
import { DATA_SCIENCE_POLICY } from "./testing/policies";

const pages = ["/jobs/data-science/"];
const withPages = { ...DATA_SCIENCE_POLICY, sourcing: { ...DATA_SCIENCE_POLICY.sourcing, remoteRocketshipPages: pages } };

describe("the default feed seeds", () => {
  it("are managed rows built from the policy", () => {
    for (const seed of FEED_SEEDS) {
      const query = seedQuery(seed, DATA_SCIENCE_POLICY);
      expect(query.managed, seed.displayName).toBe(true);
      expect(query.titles, seed.displayName).toEqual(DATA_SCIENCE_POLICY.title.include);
    }
  });

  it("are the remaining sources, enabled only where that is free or configured", () => {
    const enabled = (hasTheirStackKey: boolean, policy = DATA_SCIENCE_POLICY) =>
      Object.fromEntries(
        FEED_SEEDS.map((seed) => [seed.displayName, seed.enabled({ hasTheirStackKey, query: seedQuery(seed, policy) })]),
      );
    expect(enabled(false)).toEqual({
      TheirStack: false,
      "TheirStack — Watchlist": false,
      Jobicy: true,
      "hiring.cafe": false,
      "Remote Rocketship": false,
    });
    expect(enabled(true, withPages)).toMatchObject({ TheirStack: true, "TheirStack — Watchlist": true, "Remote Rocketship": true });
    expect(new Set(FEED_SEEDS.map((s) => s.kind))).toEqual(new Set(["theirstack", "jobicy", "hiringcafe", "remoterocketship"]));
  });
});

describe("feedSkipReason", () => {
  it("never runs a paid or managed source with no titles", () => {
    expect(feedSkipReason({ kind: "theirstack", query: { titles: [] } })).toBe("no_titles_configured");
    expect(feedSkipReason({ kind: "jobicy", query: { titles: [], managed: true } })).toBe("no_titles_configured");
    expect(feedSkipReason({ kind: "theirstack", query: { titles: [], titlePatterns: ["x"] } })).toBeNull();
    // A hand-edited free board may run untargeted (the prescreen still applies).
    expect(feedSkipReason({ kind: "jobicy", query: { titles: [] } })).toBeNull();
  });

  it("skips a page-reading board with no pages", () => {
    expect(feedSkipReason({ kind: "remoterocketship", query: { titles: ["x"] } })).toBe("no_pages_configured");
    expect(feedSkipReason({ kind: "remoterocketship", query: { titles: ["x"], pages } })).toBeNull();
  });
});

describe("effectiveFeedQuery", () => {
  it("regenerates a managed row from the live policy and leaves a hand-edited row alone", () => {
    const stale: FeedQuery = { managed: true, titles: ["old title"], creditBudget: 7 };
    const live = effectiveFeedQuery({ kind: "theirstack", query: stale }, DATA_SCIENCE_POLICY);
    expect(live.titles).toEqual(DATA_SCIENCE_POLICY.title.include);
    expect(live.creditBudget).toBe(7);
    const hand: FeedQuery = { titles: ["old title"], creditBudget: 7 };
    expect(effectiveFeedQuery({ kind: "theirstack", query: hand }, DATA_SCIENCE_POLICY)).toBe(hand);
  });
});

describe("planFeedSync", () => {
  const row = (kind: string, query: FeedQuery, enabled = true) => ({ kind, query, enabled });

  it("updates a managed row whose targeting is stale, and is idempotent", () => {
    const seed = FEED_SEEDS.find((s) => s.displayName === THEIRSTACK_GENERAL_DISPLAY_NAME)!;
    const before = seedQuery(seed, DEFAULT_FILTER_POLICY);
    const plan = planFeedSync(row("theirstack", before), DATA_SCIENCE_POLICY)!;
    expect(plan.query.titles).toEqual(DATA_SCIENCE_POLICY.title.include);
    expect(plan.enabled).toBe(true);
    expect(planFeedSync(row("theirstack", plan.query), DATA_SCIENCE_POLICY)).toBeNull();
  });

  it("never touches a hand-edited row", () => {
    expect(planFeedSync(row("theirstack", { titles: ["custom"] }), DATA_SCIENCE_POLICY)).toBeNull();
    expect(planFeedSync(row("theirstack", { titles: ["custom"], managed: false }), DATA_SCIENCE_POLICY)).toBeNull();
  });

  it("enables Remote Rocketship when pages appear and disables it when they go, otherwise leaves the flag", () => {
    const seed = FEED_SEEDS.find((s) => s.displayName === REMOTE_ROCKETSHIP_DISPLAY_NAME)!;
    const idle = seedQuery(seed, DATA_SCIENCE_POLICY);
    expect(planFeedSync(row("remoterocketship", idle, false), withPages)).toMatchObject({ enabled: true });
    const configured = seedQuery(seed, withPages);
    expect(planFeedSync(row("remoterocketship", configured, true), DATA_SCIENCE_POLICY)).toMatchObject({ enabled: false });
    // A user who disabled a configured row keeps it disabled through a sync.
    expect(planFeedSync(row("remoterocketship", configured, false), withPages)).toBeNull();
  });
});
