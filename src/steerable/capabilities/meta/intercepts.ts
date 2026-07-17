import { z } from "zod";
import { strictZodSchema } from "./schema";
import type { FactsMeta, SurfaceMeta } from "./types";

const count = z.number().int().nonnegative();
export const interceptsFacts: FactsMeta = {
  id: "intercepts.facts",
  title: "Intercepts context",
  description: "Bounded live board context for the Intercepts surface.",
  surface: "intercepts",
  update: "material_change",
  facts: [
    { key: "view.current", description: "Current board view.", schema: strictZodSchema(z.enum(["kanban", "ledger"])) },
    { key: "layout.current", description: "Current kanban layout.", schema: strictZodSchema(z.enum(["sweep", "funnel", "strata"])) },
    { key: "counts.by_temperature", description: "Pipeline count by lifecycle temperature.", schema: strictZodSchema(z.object({ new: count, alerted: count, digested: count, applied: count, dismissed: count, archived: count }).strict()) },
    { key: "counts.by_funnel_stage", description: "Tracked count by funnel stage.", schema: strictZodSchema(z.object({ saved: count, applied: count, interviewing: count, offer: count, rejected: count }).strict()) },
    { key: "counts.total_pipeline", description: "Total pipeline opportunities loaded.", schema: strictZodSchema(count) },
    { key: "counts.total_manual", description: "Total manually tracked applications loaded.", schema: strictZodSchema(count) },
    { key: "opportunities.top", description: "At most three highest-ranked opportunity summaries.", schema: strictZodSchema(z.array(z.object({ id: z.string().max(80), title: z.string().max(200), company: z.string().max(160), score: z.number().int().min(0).max(10).nullable() }).strict()).max(3)) },
    { key: "filters.active", description: "Bounded active ledger filters.", schema: strictZodSchema(z.object({ status: z.array(z.string().max(30)).max(8), route: z.array(z.string().max(30)).max(4), query: z.string().max(200).nullable() }).strict()) },
    { key: "poll.last_at", description: "Last poll timestamp when available.", schema: strictZodSchema(z.string().datetime().nullable()) },
  ],
};

export const interceptsSurface: SurfaceMeta = {
  id: "intercepts", title: "Intercepts", description: "Primary job board and application funnel.", location: { path: "/intercepts", label: "Intercepts" },
  capabilities: [
    "intercepts.facts",
    "jobs.list_opportunities",
    "tracker.list_applications",
    "tracker.create_application",
    "tracker.update_application",
    "tracker.set_stage",
    "tracker.delete_application",
    "jobs.set_track_status",
    "jobs.set_status",
    "nav.open_surface",
  ],
};
