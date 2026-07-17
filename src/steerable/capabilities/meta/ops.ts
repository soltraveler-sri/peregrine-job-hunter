import { z } from "zod";
import { strictZodSchema } from "./schema";
import type { FactsMeta, SurfaceMeta } from "./types";
const count = z.number().int().nonnegative();
export const opsFacts: FactsMeta = {
  id: "ops.facts", title: "Ops context", description: "Bounded engine-readout context.", surface: "ops", update: "material_change",
  facts: [
    { key: "last_run.summary", description: "Latest poll summary.", schema: strictZodSchema(z.object({ started_at: z.string().datetime().nullable(), jobs_new: count, errors: count }).strict()) },
    { key: "errors.recent_count", description: "Bounded recent error count.", schema: strictZodSchema(count) },
    { key: "usage.this_week", description: "Weekly used and cap values.", schema: strictZodSchema(z.object({ classifier: z.object({ used: count, cap: count }).strict(), enrichment: z.object({ used: count, cap: count }).strict() }).strict()) },
    { key: "health.status", description: "Current engine health status.", schema: strictZodSchema(z.enum(["healthy", "degraded", "idle"])) },
  ],
};
export const opsSurface: SurfaceMeta = { id: "ops", title: "Ops", description: "Read-only engine telemetry.", location: { path: "/ops", label: "Ops" }, capabilities: ["ops.facts", "ops.get_poll_status", "ops.get_usage", "nav.open_surface"] };
