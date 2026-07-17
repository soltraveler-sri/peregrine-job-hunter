import { describe, expect, it } from "vitest";
import { estimateCostMicroUsd, weekStartUtc } from "./caps";

describe("weekStartUtc (UTC Monday ledger key for the weekly cap pool)", () => {
  it("returns the same Monday for every day of an ISO week", () => {
    // 2026-06-08 is a Monday; the week runs Mon 06-08 → Sun 06-14.
    for (const d of ["2026-06-08", "2026-06-10", "2026-06-13", "2026-06-14"]) {
      expect(weekStartUtc(new Date(`${d}T12:00:00Z`))).toBe("2026-06-08");
    }
  });

  it("rolls a Sunday back to the prior Monday, and the next Monday starts a new week", () => {
    expect(weekStartUtc(new Date("2026-06-14T23:59:00Z"))).toBe("2026-06-08"); // Sunday
    expect(weekStartUtc(new Date("2026-06-15T00:00:00Z"))).toBe("2026-06-15"); // next Monday
  });

  it("uses the UTC calendar day (a late-Sunday-UTC instant stays in that week)", () => {
    expect(weekStartUtc(new Date("2026-06-14T23:30:00Z"))).toBe("2026-06-08");
  });
});

describe("estimateCostMicroUsd (list pricing per MTok)", () => {
  it("haiku: $1 in / $5 out", () => {
    // 1M in + 1M out = $6 = 6,000,000 µ$
    expect(estimateCostMicroUsd("claude-haiku-4-5", 1_000_000, 1_000_000)).toBe(6_000_000);
    // typical classifier call: ~1k in, 100 out ≈ $0.0015
    expect(estimateCostMicroUsd("claude-haiku-4-5", 1000, 100)).toBe(1500);
  });

  it("sonnet: $3 in / $15 out — observed enrichment ≈ $0.008", () => {
    expect(estimateCostMicroUsd("claude-sonnet-4-6", 1429, 217)).toBe(
      Math.round(1429 * 3 + 217 * 15),
    ); // 7542 µ$ ≈ $0.0075
  });

  it("matches dated model variants by prefix", () => {
    expect(estimateCostMicroUsd("claude-haiku-4-5-20251001", 1000, 0)).toBe(1000);
  });

  it("unknown models overestimate at the top tier rather than undercount", () => {
    expect(estimateCostMicroUsd("claude-future-9", 1000, 1000)).toBe(1000 * 5 + 1000 * 25);
  });
});
