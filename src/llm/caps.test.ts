import { afterEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
vi.mock("@/db/client", () => ({ getDb: vi.fn() }));
vi.mock("@/core/settings", () => ({ getLlmCaps: vi.fn() }));
import { getDb } from "@/db/client";
import {
  estimateCostMicroUsd,
  isPricingConfirmed,
  recordUsage,
  weekStartUtc,
} from "./caps";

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
  it("prices Haiku 5.5 conservatively at the long-context tier", () => {
    expect(estimateCostMicroUsd("claude-haiku-5-5", 1000, 100)).toBe(750);
  });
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

describe("usage accounting", () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
  });
  it("records claude-cli subscription calls at $0, as a confirmed rate", () => {
    expect(estimateCostMicroUsd("claude-cli:sonnet", 50_000, 2_000)).toBe(0);
    expect(estimateCostMicroUsd("claude-cli:claude-opus-5-5", 1000, 100)).toBe(0);
    expect(isPricingConfirmed("claude-cli:haiku")).toBe(true);
  });
  it("prices Opus 5.5 before the generic Opus tier", () => {
    expect(estimateCostMicroUsd("claude-opus-5-5", 1000, 100)).toBe(6000);
    expect(estimateCostMicroUsd("claude-opus-5-5-20261019", 1000, 100)).toBe(6000);
    expect(isPricingConfirmed("claude-opus-5-5")).toBe(true);
    expect(estimateCostMicroUsd("claude-opus-4-6", 1000, 100)).toBe(7500);
  });
  it("adds extra per-call fees to token cost in the same usage write", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-19T15:00:00Z"));
    const execute = vi.fn().mockResolvedValue({ rows: [] });
    vi.mocked(getDb).mockReturnValue({ execute } as unknown as ReturnType<typeof getDb>);
    await recordUsage("agent", "claude-opus-5-5", 1000, 100, {
      countCalls: 1,
      extraCostMicroUsd: 10_000,
    });
    const query = new PgDialect().sqlToQuery(execute.mock.calls[0][0]);
    expect(query.params.slice(0, 6)).toEqual(["2026-10-19", "agent", 1, 1000, 100, 16_000]);
    expect(query.params.at(-1)).toBe(16_000);
  });
  it("leaves token-only costs unchanged when no extra cost is supplied", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-19T15:00:00Z"));
    const execute = vi.fn().mockResolvedValue({ rows: [] });
    vi.mocked(getDb).mockReturnValue({ execute } as unknown as ReturnType<typeof getDb>);
    await recordUsage("agent", "claude-sonnet-5-5", 1000, 100);
    expect(new PgDialect().sqlToQuery(execute.mock.calls[0][0]).params.slice(0, 6)).toEqual([
      "2026-10-19",
      "agent",
      0,
      1000,
      100,
      3000,
    ]);
  });
});
