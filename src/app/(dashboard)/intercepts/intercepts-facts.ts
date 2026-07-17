export type InterceptsView = "kanban" | "ledger";
// V6.75 §A: the weighted-columns layout was retired and the states-of-attention
// board (formerly "drift") took the name "sweep". Tab order: sweep, funnel, strata.
export type InterceptsLayout = "sweep" | "funnel" | "strata";

export interface InterceptsLedgerFilters {
  status: string;
  origin: string;
  route: string;
  eligibility: string;
  company: string;
  minScore: string;
}

const ACTIVE_STATUSES = ["new", "alerted", "digested"];

/** Overlay client-only board state onto the server-bounded facts snapshot. */
export function buildInteractiveInterceptFacts(
  base: Record<string, unknown>,
  view: InterceptsView,
  layout: InterceptsLayout,
  filters: InterceptsLedgerFilters,
): Record<string, unknown> {
  const ledgerActive = view === "ledger";
  const status =
    !ledgerActive || filters.status === "all"
      ? []
      : filters.status === "active"
        ? ACTIVE_STATUSES
        : [filters.status];
  const queryParts = ledgerActive
    ? [
        filters.company.trim() ? `company:${filters.company.trim()}` : "",
        filters.minScore.trim() ? `min-score:${filters.minScore.trim()}` : "",
        filters.origin ? `origin:${filters.origin}` : "",
        filters.eligibility ? `eligibility:${filters.eligibility}` : "",
      ].filter(Boolean)
    : [];

  return {
    ...base,
    "view.current": view,
    "layout.current": layout,
    "filters.active": {
      status,
      route: ledgerActive && filters.route ? [filters.route] : [],
      query: queryParts.length > 0 ? queryParts.join(" ").slice(0, 200) : null,
    },
  };
}
