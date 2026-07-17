export interface WatchlistCompanyFilterRow {
  name: string;
  tier: string;
  status: string;
  atsType: string;
}

export interface WatchlistCompanyFilters {
  name: string;
  tier: string;
  status: string;
  ats: string;
}

export const EMPTY_WATCHLIST_FILTERS: WatchlistCompanyFilters = {
  name: "",
  tier: "",
  status: "",
  ats: "",
};

export function filterWatchlistCompanies<T extends WatchlistCompanyFilterRow>(
  rows: T[],
  filters: WatchlistCompanyFilters,
): T[] {
  const query = filters.name.trim().toLocaleLowerCase();
  return rows.filter((row) => {
    if (query && !row.name.toLocaleLowerCase().includes(query)) return false;
    if (filters.tier && row.tier !== filters.tier) return false;
    if (filters.status && row.status !== filters.status) return false;
    if (filters.ats && row.atsType !== filters.ats) return false;
    return true;
  });
}
