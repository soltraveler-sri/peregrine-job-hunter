import { describe, expect, it } from "vitest";
import { funnelStage, FUNNEL_STAGES, type TrackStatus } from "./opportunity";

/**
 * Funnel-membership derivation (V6.75 §B). These cases pin the reconciliation
 * of the two status systems — the bug was that the funnel only read
 * `trackStatus`, so real applications (lifecycle status "applied", trackStatus
 * null) never appeared. The rules must be pure, total, and honor an explicit
 * funnel override over the derived lifecycle stage.
 */

type Case = { status: string; trackStatus: TrackStatus | null };
const at = (status: string, trackStatus: TrackStatus | null = null): Case => ({
  status,
  trackStatus,
});

describe("funnelStage", () => {
  it("puts a real application (status=applied, no explicit stage) in the Applied column", () => {
    // This is THE bug the fix targets: header-marked applications were invisible.
    expect(funnelStage(at("applied"))).toBe("applied");
  });

  it("keeps live pipeline states out of the funnel", () => {
    expect(funnelStage(at("new"))).toBeNull();
    expect(funnelStage(at("alerted"))).toBeNull();
    expect(funnelStage(at("digested"))).toBeNull();
  });

  it("keeps dismissed/archived jobs out of the funnel when never applied", () => {
    expect(funnelStage(at("dismissed"))).toBeNull();
    expect(funnelStage(at("archived"))).toBeNull();
  });

  it("lets an explicit funnel stage win over the lifecycle status (one-way sync)", () => {
    // Advancing an applied job to Interviewing must persist even though the
    // lifecycle field stays "applied" — the two axes must not fight.
    expect(funnelStage(at("applied", "interviewing"))).toBe("interviewing");
    expect(funnelStage(at("applied", "offer"))).toBe("offer");
    expect(funnelStage(at("applied", "rejected"))).toBe("rejected");
  });

  it("honors an explicit stage even on a non-applied lifecycle status", () => {
    // Filing a still-live role as Saved from the funnel is a legitimate override.
    expect(funnelStage(at("new", "saved"))).toBe("saved");
    expect(funnelStage(at("digested", "saved"))).toBe("saved");
  });

  it("keeps an applied job in the funnel after it is later archived, once a stage is materialized", () => {
    // The write-time sync materializes trackStatus='applied' on the apply flip,
    // so a subsequent archive does not silently drop the application.
    expect(funnelStage(at("archived", "applied"))).toBe("applied");
  });

  it("resolves every derived stage to a real funnel column", () => {
    const columns = new Set<TrackStatus>(FUNNEL_STAGES.map((s) => s.key));
    for (const c of [at("applied"), at("new", "saved"), at("applied", "offer")]) {
      const stage = funnelStage(c);
      expect(stage).not.toBeNull();
      expect(columns.has(stage as TrackStatus)).toBe(true);
    }
  });

  it("is pure — a manual card (always carries a stage) reads back that stage", () => {
    for (const s of FUNNEL_STAGES) {
      expect(funnelStage(at("manual", s.key))).toBe(s.key);
    }
  });
});
