import { describe, expect, it } from "vitest";
import { FEED_JOB_DEADLINE_MS, orderFeedQueue } from "./pipeline";

const at = (minute: number) => new Date(Date.UTC(2026, 0, 5, 12, minute));

describe("orderFeedQueue", () => {
  it("orders oldest first and keeps input order between equal timestamps", () => {
    const ordered = orderFeedQueue([
      { id: "c", firstSeenAt: at(3) },
      { id: "a", firstSeenAt: at(1) },
      { id: "b1", firstSeenAt: at(2) },
      { id: "b2", firstSeenAt: at(2) },
    ]);
    expect(ordered.map((j) => j.id)).toEqual(["a", "b1", "b2", "c"]);
  });

  it("stops the feed-job loop before the function's 300-second limit", () => {
    expect(FEED_JOB_DEADLINE_MS).toBe(240_000);
  });
});
