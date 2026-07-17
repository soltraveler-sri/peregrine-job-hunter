import { describe, expect, it } from "vitest";
import {
  EMPTY_WATCHLIST_FILTERS,
  filterWatchlistCompanies,
  type WatchlistCompanyFilterRow,
} from "./watchlist-filters";

const rows: WatchlistCompanyFilterRow[] = [
  { name: "Acme Systems", tier: "A", status: "active", atsType: "greenhouse" },
  { name: "Beta Works", tier: "B", status: "paused", atsType: "lever" },
  { name: "Acme Labs", tier: "B", status: "active", atsType: "ashby" },
];

describe("filterWatchlistCompanies", () => {
  it("matches company names case-insensitively", () => {
    expect(
      filterWatchlistCompanies(rows, { ...EMPTY_WATCHLIST_FILTERS, name: " ACME " }),
    ).toHaveLength(2);
  });

  it("combines tier, status, and ATS filters", () => {
    expect(
      filterWatchlistCompanies(rows, {
        name: "",
        tier: "B",
        status: "active",
        ats: "ashby",
      }),
    ).toEqual([rows[2]]);
  });
});
