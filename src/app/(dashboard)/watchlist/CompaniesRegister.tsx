"use client";

import { useMemo, useState } from "react";
import { Button } from "@/components/ui";
import { AutoSubmitSelect } from "@/components/ui/AutoSubmitSelect";
import { timeAgo } from "@/lib/format";
import { updateCompany } from "../actions";
import {
  EMPTY_WATCHLIST_FILTERS,
  filterWatchlistCompanies,
  type WatchlistCompanyFilters,
} from "./watchlist-filters";

export interface WatchlistCompanyRow {
  id: string;
  name: string;
  careersUrl: string;
  atsType: string;
  tier: "A" | "B" | "W";
  status: "active" | "paused";
  lastSuccessAt: string | null;
  openJobs: number;
  consecutiveFailures: number;
  industryTags: string[];
}

/**
 * Render only the first CAP rows until asked (V6.75 §F): the full register is
 * ~200 companies (a >20,000px scroll). Filtering runs over the entire set, so
 * anything is one search away; the cap only trims the initial idle wall.
 */
const CAP = 40;

export function CompaniesRegister({ rows }: { rows: WatchlistCompanyRow[] }) {
  const [filters, setFilters] = useState<WatchlistCompanyFilters>(EMPTY_WATCHLIST_FILTERS);
  const [showAll, setShowAll] = useState(false);
  const visible = useMemo(() => filterWatchlistCompanies(rows, filters), [filters, rows]);
  const shown = showAll ? visible : visible.slice(0, CAP);
  const atsOptions = useMemo(
    () => Array.from(new Set(rows.map((row) => row.atsType))).sort(),
    [rows],
  );

  const setFilter = (key: keyof WatchlistCompanyFilters, value: string) =>
    setFilters((current) => ({ ...current, [key]: value }));

  return (
    <>
      <div className="px-4 pb-4 pt-4">
        <div className="mb-3 flex items-center gap-3">
          <span className="font-mono text-[8px] uppercase tracking-[0.15em] text-faint">
            {shown.length} of {visible.length}
            {visible.length !== rows.length ? ` · ${rows.length} total` : ""} · in-memory filter
          </span>
          <span className="h-px flex-1" style={{ background: "var(--pg-rule-h-left)" }} />
        </div>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <FilterField label="Name">
            <input
              value={filters.name}
              onChange={(event) => setFilter("name", event.target.value)}
              placeholder="company…"
              className="rounded-[4px] border border-hairline-2 bg-black/40 px-2 py-2 font-mono text-xs text-body outline-none placeholder:text-faint focus:border-[rgba(231,226,216,0.32)]"
            />
          </FilterField>
          <FilterField label="Tier">
            <FilterSelect
              value={filters.tier}
              onChange={(value) => setFilter("tier", value)}
              options={[
                ["", "any"],
                ["A", "A"],
                ["B", "B"],
                ["W", "W"],
              ]}
            />
          </FilterField>
          <FilterField label="Status">
            <FilterSelect
              value={filters.status}
              onChange={(value) => setFilter("status", value)}
              options={[
                ["", "any"],
                ["active", "active"],
                ["paused", "paused"],
              ]}
            />
          </FilterField>
          <FilterField label="ATS">
            <FilterSelect
              value={filters.ats}
              onChange={(value) => setFilter("ats", value)}
              options={[
                ["", "any"],
                ...atsOptions.map((ats) => [ats, ats] as [string, string]),
              ]}
            />
          </FilterField>
        </div>
      </div>

      <div className="overflow-x-auto">
        <div className="min-w-[760px]">
          <div
            className="grid grid-cols-[minmax(160px,1.4fr)_110px_120px_140px_110px_70px_minmax(180px,1fr)_64px] items-center gap-2 border-b px-4 py-2.5"
            style={{ borderColor: "rgba(231,226,216,0.06)" }}
          >
            {[
              "Company",
              "ATS",
              "Tier / status",
              "Last success",
              "Open jobs",
              "Fails",
              "Tags",
              "",
            ].map((heading) => (
              <span key={heading} className="tlm">
                {heading}
              </span>
            ))}
          </div>
          {visible.length === 0 ? (
            <p className="px-4 py-8 text-center text-sm text-mid">
              No companies match these filters.
            </p>
          ) : (
            shown.map((company) => {
              const failing = company.consecutiveFailures > 0;
              const paused = company.status === "paused";
              return (
                <form
                  key={company.id}
                  action={updateCompany}
                  className="grid grid-cols-[minmax(160px,1.4fr)_110px_120px_140px_110px_70px_minmax(180px,1fr)_64px] items-center gap-2 border-b px-4 py-2.5 transition-colors last:border-b-0 hover:bg-[rgba(231,226,216,0.025)]"
                  style={{ borderColor: "var(--pg-rule-faint)" }}
                >
                  <input type="hidden" name="id" value={company.id} />
                  <span
                    className="truncate text-sm"
                    style={{
                      color: failing
                        ? "var(--color-bone)"
                        : paused
                          ? "var(--color-dim)"
                          : "var(--color-body)",
                    }}
                    title={company.careersUrl}
                  >
                    {company.name}
                  </span>
                  <span className="font-mono text-xs uppercase tracking-wider text-mid">
                    {company.atsType}
                  </span>
                  <span className="flex items-center gap-1.5">
                    <AutoSubmitSelect
                      name="tier"
                      defaultValue={company.tier}
                      title="changing saves immediately"
                      options={[
                        ["A", "A"],
                        ["B", "B"],
                        ["W", "W"],
                      ]}
                      className="rounded-[3px] border border-hairline-2 bg-black/40 px-1 py-0.5 font-mono text-[0.625rem] text-body outline-none"
                    />
                    <AutoSubmitSelect
                      name="status"
                      defaultValue={company.status}
                      title="changing saves immediately"
                      options={[
                        ["active", "active"],
                        ["paused", "paused"],
                      ]}
                      className="rounded-[3px] border border-hairline-2 bg-black/40 px-1 py-0.5 font-mono text-[0.625rem] text-body outline-none"
                    />
                    <span
                      className="size-1.5 shrink-0 rounded-full"
                      style={{
                        background: failing
                          ? "var(--color-bone)"
                          : paused
                            ? "var(--color-fainter)"
                            : "#5c6361",
                        boxShadow: failing ? "var(--pg-dot-glow-fail)" : "none",
                      }}
                    />
                  </span>
                  <span
                    className="font-mono text-xs"
                    style={{ color: failing ? "var(--color-body)" : "var(--color-mid)" }}
                  >
                    {company.lastSuccessAt
                      ? `${timeAgo(new Date(company.lastSuccessAt))} ago`
                      : "never"}
                  </span>
                  <span className="font-mono text-xs tabular-nums text-mid">
                    {company.openJobs}
                  </span>
                  <span
                    className="font-mono text-sm tabular-nums"
                    style={{ color: failing ? "var(--color-bone)" : "var(--color-faint)" }}
                  >
                    {company.consecutiveFailures}
                  </span>
                  <input
                    name="tags"
                    defaultValue={company.industryTags.join("; ")}
                    placeholder="tags; semicolon; separated"
                    className="rounded-[3px] border border-transparent bg-transparent px-1 py-0.5 font-mono text-[0.6875rem] text-mid outline-none placeholder:text-faint focus:border-hairline-2 focus:bg-black/40"
                  />
                  <Button type="submit" variant="ghost">
                    Save
                  </Button>
                </form>
              );
            })
          )}
          {!showAll && visible.length > CAP && (
            <button
              type="button"
              onClick={() => setShowAll(true)}
              className="w-full cursor-pointer border-b py-3.5 text-center font-mono text-[9.5px] uppercase tracking-[0.16em] text-dim transition-colors hover:text-body"
              style={{ borderColor: "var(--pg-rule-faint)" }}
            >
              Show all {visible.length} ↓
            </button>
          )}
        </div>
      </div>
    </>
  );
}

function FilterField({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className="tlm">{label}</span>
      {children}
    </label>
  );
}

function FilterSelect({
  value,
  onChange,
  options,
}: {
  value: string;
  onChange: (value: string) => void;
  options: Array<[string, string]>;
}) {
  return (
    <select
      value={value}
      onChange={(event) => onChange(event.target.value)}
      className="rounded-[4px] border border-hairline-2 bg-black/40 px-2 py-2 font-mono text-xs text-body outline-none focus:border-[rgba(231,226,216,0.32)]"
    >
      {options.map(([value, label]) => (
        <option key={value} value={value}>
          {label}
        </option>
      ))}
    </select>
  );
}
