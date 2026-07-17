import { interceptsFacts, interceptsSurface } from "./intercepts";
import { jobDetailFacts, jobDetailSurface } from "./job-detail";
import { lettersFacts, lettersSurface } from "./letters";
import { opsFacts, opsSurface } from "./ops";
import { readToolMeta } from "./read-tools";
import { settingsFacts, settingsSurface } from "./settings";
import { watchlistFacts, watchlistSurface } from "./watchlist";
import type { FactsMeta, SurfaceMeta } from "./types";

export * from "./actions";
export * from "./read-tools";
export * from "./types";

export const surfaceMeta = [interceptsSurface, jobDetailSurface, watchlistSurface, lettersSurface, settingsSurface, opsSurface] as const satisfies readonly SurfaceMeta[];
export const factsMeta = [interceptsFacts, jobDetailFacts, watchlistFacts, lettersFacts, settingsFacts, opsFacts] as const satisfies readonly FactsMeta[];
export { readToolMeta };

export function validateFactsSnapshot(facts: FactsMeta, snapshot: Record<string, unknown>): Record<string, unknown> {
  const declared = new Set(facts.facts.map((fact) => fact.key));
  const keys = Object.keys(snapshot);
  const extra = keys.find((key) => !declared.has(key));
  const missing = facts.facts.find((fact) => !(fact.key in snapshot));
  if (extra) throw new Error(`Undeclared fact key \"${extra}\" for ${facts.id}.`);
  if (missing) throw new Error(`Missing fact key \"${missing.key}\" for ${facts.id}.`);
  for (const fact of facts.facts) fact.schema.parse(snapshot[fact.key]);
  return snapshot;
}
