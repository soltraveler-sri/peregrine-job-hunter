import { desc, eq, isNotNull, or, sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import { companies, enrichments, jobs, trackedApplications } from "@/db/schema";
import { listAdapters, listFeedAdapters } from "@/adapters";
import { getPollHealth } from "@/core/pipeline";
import { DashboardShell } from "@/components/shell/DashboardShell";
import { timeAgo } from "@/lib/format";
import { InterceptsBoard } from "./InterceptsBoard";
import { funnelStage, type Opportunity } from "./opportunity";
import { mergeOpportunityRows } from "./opportunity-window";

export const metadata = { title: "Peregrine — Intercepts" };
export const dynamic = "force-dynamic";

/**
 * Intercepts (DESIGN-V3 §5) — the primary surface. Every scored role arranged
 * by its state of attention. The default, core view is the Sweep/Funnel/Strata
 * kanban; a secondary Ledger tab holds the dense power-filter. The server pulls
 * a generous window across every lifecycle stage; the client board groups and
 * filters it in-memory so layout/tab switches are instant.
 */
const WINDOW = 400;

export default async function InterceptsPage() {
  const db = getDb();
  const poll = await getPollHealth();

  const boardIds = new Set<string>(listAdapters().map((a) => a.id));

  const opportunitySelection = {
    id: jobs.id,
    title: jobs.title,
    status: jobs.status,
    route: jobs.route,
    workplaceType: jobs.workplaceType,
    locationEligibility: jobs.locationEligibility,
    filterFlags: jobs.filterFlags,
    firstSeenAt: jobs.firstSeenAt,
    source: jobs.source,
    trackStatus: jobs.trackStatus,
    companyName: companies.name,
    atsType: companies.atsType,
    score: enrichments.score,
  };

  const windowRows = await db
    .select(opportunitySelection)
    .from(jobs)
    .innerJoin(companies, eq(companies.id, jobs.companyId))
    .leftJoin(enrichments, eq(enrichments.jobId, jobs.id))
    .orderBy(sql`${enrichments.score} desc nulls last`, desc(jobs.firstSeenAt))
    .limit(WINDOW);

  // Funnel membership is operator-authored durable state, so it must not be
  // bounded by the discovery score window. Fetch every funnel member — an
  // explicit trackStatus OR a real application (lifecycle status "applied",
  // even if never explicitly filed; see funnelStage §B) — and union it into
  // the payload; untracked/non-applied jobs remain capped at WINDOW.
  const trackedRows = await db
    .select(opportunitySelection)
    .from(jobs)
    .innerJoin(companies, eq(companies.id, jobs.companyId))
    .leftJoin(enrichments, eq(enrichments.jobId, jobs.id))
    .where(or(isNotNull(jobs.trackStatus), eq(jobs.status, "applied")))
    .orderBy(sql`${enrichments.score} desc nulls last`, desc(jobs.firstSeenAt));
  const rows = mergeOpportunityRows(windowRows, trackedRows);

  // Intentional per-request snapshot: every age label in this render uses one
  // clock value, avoiding drift between cards while keeping the page dynamic.
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const opportunities: Opportunity[] = rows.map((r) => ({
    id: r.id,
    title: r.title,
    company: r.companyName,
    ats: r.atsType,
    workplace: r.workplaceType,
    eligibility: r.locationEligibility,
    score: r.score,
    status: r.status,
    route: r.route,
    source: r.source,
    origin: boardIds.has(r.source) ? "board" : "feed",
    flags: r.filterFlags,
    postedAgo: timeAgo(r.firstSeenAt),
    ageMin: Math.max(0, Math.round((now - r.firstSeenAt.getTime()) / 60_000)),
    trackStatus: r.trackStatus,
  }));

  // Manually-tracked applications (isolated table) — funnel-only cards that
  // never came from the pipeline. Mapped into the same Opportunity shape with
  // an id namespaced by "manual:" so it can't collide with a job UUID and the
  // board can route stage edits to the right table.
  const manualRows = await db
    .select()
    .from(trackedApplications)
    .orderBy(desc(trackedApplications.createdAt));
  const manualOpportunities: Opportunity[] = manualRows.map((m) => ({
    id: `manual:${m.id}`,
    title: m.title,
    company: m.company,
    ats: "manual",
    workplace: "—",
    eligibility: "unknown",
    score: null,
    status: "manual",
    route: null,
    source: "manual",
    origin: "manual",
    flags: [],
    postedAgo: timeAgo(m.createdAt),
    ageMin: Math.max(0, Math.round((now - m.createdAt.getTime()) / 60_000)),
    trackStatus: m.status,
    description: m.description,
  }));

  const newCount = opportunities.filter((o) => o.status === "new").length;
  const inFlight = opportunities.filter((o) => o.status === "applied").length;
  const live = opportunities.filter(
    (o) => !["applied", "dismissed", "archived"].includes(o.status),
  ).length;
  const sub = `${live} ACTIVE · ${newCount} NEW · ${inFlight} IN FLIGHT`;

  return (
    <DashboardShell
      active="intercepts"
      title="Intercepts"
      sub={sub}
      pollAgeMinutes={poll.lastPollAgeMinutes}
    >
      <InterceptsBoard
        steeringSnapshot={{
          "view.current": "kanban",
          "layout.current": "sweep",
          "counts.by_temperature": Object.fromEntries(
            ["new", "alerted", "digested", "applied", "dismissed", "archived"].map((status) => [
              status,
              opportunities.filter((opportunity) => opportunity.status === status).length,
            ]),
          ),
          "counts.by_funnel_stage": Object.fromEntries(
            ["saved", "applied", "interviewing", "offer", "rejected"].map((stage) => [
              stage,
              [...opportunities, ...manualOpportunities].filter(
                (opportunity) => funnelStage(opportunity) === stage,
              ).length,
            ]),
          ),
          "counts.total_pipeline": opportunities.length,
          "counts.total_manual": manualOpportunities.length,
          "opportunities.top": opportunities
            .slice(0, 3)
            .map((opportunity) => ({
              id: opportunity.id,
              title: opportunity.title,
              company: opportunity.company,
              score: opportunity.score,
            })),
          "filters.active": { status: [], route: [], query: null },
          "poll.last_at":
            poll.lastPollAgeMinutes === null
              ? null
              : new Date(now - poll.lastPollAgeMinutes * 60_000).toISOString(),
        }}
        opportunities={opportunities}
        manual={manualOpportunities}
        feedAdapters={listFeedAdapters().map((a) => ({ id: a.id, label: a.id }))}
      />
    </DashboardShell>
  );
}
