import type { Temp } from "@/components/ui";

/**
 * The Intercepts surface's view model (DESIGN-V3 §5). A scored role, reduced to
 * a serializable shape the server passes to the client board. The kanban groups
 * these by *state of attention* (temperature); the ledger filters over them.
 */
/**
 * Application-funnel stage — an operator organization overlay independent of
 * the pipeline lifecycle `status`. Kept as a local string-literal union (NOT
 * imported from @/db/schema) so this client-consumed module never pulls Drizzle
 * into the browser bundle. Must stay in sync with schema `TRACK_STATUSES`.
 */
export type TrackStatus = "saved" | "applied" | "interviewing" | "offer" | "rejected";

export interface Opportunity {
  id: string;
  title: string;
  company: string;
  ats: string;
  workplace: string;
  eligibility: string;
  score: number | null;
  status: string;
  route: string | null;
  source: string;
  /** board / feed = pipeline-sourced; manual = hand-added funnel-only card. */
  origin: "board" | "feed" | "manual";
  flags: string[];
  postedAgo: string;
  ageMin: number;
  /** Funnel stage (null = untracked). Manual cards always carry one. */
  trackStatus: TrackStatus | null;
  /** Only set for manual (origin "manual") cards — powers the edit popover. */
  description?: string;
}

/**
 * An opportunity's attention tier — the engine behind the kanban columns and
 * card luminance. Settled roles recede to `dormant`; fresh high-fit or
 * instant-routed live roles reach `hot` (bone). See DESIGN-V3 §5.1.
 */
export function opportunityTemp(o: Opportunity): Temp {
  if (o.status === "applied" || o.status === "dismissed" || o.status === "archived") {
    return "dormant"; // settled — receded
  }
  const score = o.score ?? 0;
  // surfaced = still live in triage (new / alerted / digested)
  if (o.route === "instant" || score >= 8) return "hot"; // instant or exceptional fit
  if (score >= 5) return "active"; // moderate fit — worth a look
  return "stirring"; // low-fit or unscored — on the radar
}

/**
 * Funnel membership + column for an opportunity — the single source of truth
 * reconciling Peregrine's TWO status systems (V6.75 §B):
 *
 *   • lifecycle `status`  (new → applied/dismissed/archived) — the header
 *     control the operator actually uses to triage a role.
 *   • funnel `trackStatus` (saved → applied → interviewing → offer → rejected)
 *     — the application-tracker overlay.
 *
 * The funnel must show real applications, not just explicitly-filed ones, so
 * membership derives as:
 *   1. an explicit `trackStatus` always wins (operator intent — this is what
 *      lets an Interviewing/Offer/Rejected override persist over the lifecycle
 *      field; the sync is one-way);
 *   2. otherwise a job that reached the "applied" lifecycle state enters at the
 *      Applied column (every real application is a funnel member);
 *   3. everything else is absent (returns null).
 *
 * Manual cards always carry a `trackStatus`, so they are covered by rule 1.
 * Pure and total — the funnel board, counts, and steering facts all read it.
 */
export function funnelStage(o: Pick<Opportunity, "status" | "trackStatus">): TrackStatus | null {
  if (o.trackStatus) return o.trackStatus;
  if (o.status === "applied") return "applied";
  return null;
}

/** The card's sub-status pill — keeps the tracker legible inside `dormant`. */
export function statusLabel(o: Opportunity): string {
  switch (o.status) {
    case "new":
      return "NEW";
    case "alerted":
      return o.route === "instant" ? "INSTANT" : "ALERTED";
    case "digested":
      return "DIGESTED";
    case "applied":
      return "APPLIED";
    case "dismissed":
      return "DISMISSED";
    case "archived":
      return "ARCHIVED";
    default:
      return o.status.toUpperCase();
  }
}

export interface FitTier {
  key: string;
  label: string;
  test: (score: number | null) => boolean;
}

/** Fit bands for the Strata layout (priority as depth). */
export const FIT_TIERS: FitTier[] = [
  { key: "exceptional", label: "EXCEPTIONAL · 9+", test: (s) => s != null && s >= 9 },
  { key: "strong", label: "STRONG · 7–8", test: (s) => s != null && s >= 7 && s < 9 },
  { key: "moderate", label: "MODERATE · 5–6", test: (s) => s != null && s >= 5 && s < 7 },
  { key: "low", label: "LOW · ≤4", test: (s) => s == null || s < 5 },
];

/** Column order for the temperature layouts — signal flows right. */
export const TEMP_ORDER: Temp[] = ["dormant", "stirring", "active", "hot"];

export interface FunnelStage {
  key: TrackStatus;
  label: string;
}

/**
 * The Funnel board's columns (DESIGN: the classic 5-stage application funnel).
 * Left→right is the natural progression of an application. Order is also the
 * <select> order on each card's stage control.
 */
export const FUNNEL_STAGES: FunnelStage[] = [
  { key: "saved", label: "Saved" },
  { key: "applied", label: "Applied" },
  { key: "interviewing", label: "Interviewing" },
  { key: "offer", label: "Offer" },
  { key: "rejected", label: "Rejected" },
];
