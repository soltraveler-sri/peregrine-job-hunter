import { z } from "zod";
import { strictZodSchema } from "./schema";
import type { FactsMeta, SurfaceMeta } from "./types";
const count = z.number().int().nonnegative();
export const watchlistFacts: FactsMeta = {
  id: "watchlist.facts", title: "Watchlist context", description: "Bounded company-fleet context.", surface: "watchlist", update: "material_change",
  facts: [
    { key: "counts.by_status", description: "Company counts by status.", schema: strictZodSchema(z.object({ active: count, paused: count, resolve_failed: count, discovered: count, ignored: count }).strict()) },
    { key: "counts.by_tier", description: "Company counts by tier.", schema: strictZodSchema(z.object({ A: count, B: count }).strict()) },
    { key: "resolve_failed.count", description: "Number of failed resolutions.", schema: strictZodSchema(count) },
    { key: "discovered.count", description: "Number of discovered prospects.", schema: strictZodSchema(count) },
    { key: "poll.last_at", description: "Last completed poll timestamp.", schema: strictZodSchema(z.string().datetime().nullable()) },
    { key: "poll_window.active_now", description: "Whether the configured poll window is open.", schema: strictZodSchema(z.boolean()) },
  ],
};
export const watchlistSurface: SurfaceMeta = { id: "watchlist", title: "Watchlist", description: "Company fleet management.", location: { path: "/watchlist", label: "Watchlist" }, capabilities: ["watchlist.facts", "watchlist.list_companies", "watchlist.add_company", "watchlist.update_company", "watchlist.retry_resolve", "watchlist.promote_company", "watchlist.dismiss_discovered", "poll.trigger_run", "nav.open_surface"] };
