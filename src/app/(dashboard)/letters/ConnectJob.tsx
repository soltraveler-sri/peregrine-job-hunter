"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Button, Pill, cx } from "@/components/ui";
import { connectJob, searchOpportunities } from "./actions";

/**
 * Connect-a-job overlay (V5 §2.C) — an in-console picker (not a route change)
 * sourced from the existing opportunity list. Selecting a job posts the
 * idempotent `connectJob` action (one conversation per job). Search filters the
 * bounded list client-side.
 */

export interface Opportunity {
  id: string;
  title: string;
  company: string;
  score: number | null;
  status: string;
  route: string | null;
}

export function ConnectJob({
  opportunities,
  variant = "primary",
  label = "Connect a job",
}: {
  opportunities: Opportunity[];
  variant?: "primary" | "ghost";
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [serverResults, setServerResults] = useState<Opportunity[] | null>(null);
  const [searching, setSearching] = useState(false);
  const searchSeq = useRef(0);

  // A typed query searches the WHOLE pipeline server-side (the preload is a
  // bounded top-50 window — E2E finding: client filtering it reads as a full
  // search but silently misses most jobs). Debounced; stale replies dropped.
  useEffect(() => {
    const q = query.trim();
    const seq = ++searchSeq.current;
    // All state updates happen inside the debounce tick (react-compiler rule:
    // no synchronous setState in the effect body).
    const timer = setTimeout(() => {
      if (!q) {
        setServerResults(null);
        setSearching(false);
        return;
      }
      setSearching(true);
      searchOpportunities(q)
        .then((rows) => {
          if (searchSeq.current === seq) setServerResults(rows);
        })
        .catch(() => {
          if (searchSeq.current === seq) setServerResults(null);
        })
        .finally(() => {
          if (searchSeq.current === seq) setSearching(false);
        });
    }, q ? 250 : 0);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return opportunities;
    if (serverResults) return serverResults;
    // Instant local narrowing while the server search is in flight.
    return opportunities.filter(
      (job) =>
        job.title.toLowerCase().includes(q) || job.company.toLowerCase().includes(q),
    );
  }, [opportunities, query, serverResults]);

  return (
    <>
      <Button variant={variant} onClick={() => setOpen(true)}>
        {label}
      </Button>

      {open && (
        <div
          className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 px-4 pt-[12vh]"
          onClick={() => setOpen(false)}
        >
          <div
            className="facet relative w-full max-w-[640px] overflow-hidden"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="sheen" />
            <header className="relative flex items-center justify-between gap-3 px-5 py-3">
              <span className="tlm">Connect a target</span>
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="font-mono text-[9px] uppercase tracking-[0.18em] text-dim hover:text-mid"
              >
                esc ✕
              </button>
              <span
                className="pointer-events-none absolute inset-x-5 bottom-0 h-px"
                style={{ background: "var(--pg-rule-h-left)" }}
              />
            </header>
            <div className="relative px-5 py-4">
              <input
                autoFocus
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="⌕ search title / company…"
                className="w-full rounded-[4px] border border-hairline-2 bg-black/40 px-3 py-2 font-mono text-xs text-body outline-none placeholder:text-faint focus:border-[rgba(231,226,216,0.32)]"
              />
              <div className="mt-3 flex max-h-[46vh] flex-col overflow-y-auto">
                {filtered.length === 0 ? (
                  <p className="py-4 text-center text-xs text-mid">
                    {searching ? "Searching the pipeline…" : "No matching opportunities."}
                  </p>
                ) : (
                  filtered.map((job) => (
                    <form
                      key={job.id}
                      action={connectJob}
                      className="flex items-center gap-3 border-b py-2.5 last:border-b-0"
                      style={{ borderColor: "var(--pg-rule-faint)" }}
                    >
                      <input type="hidden" name="jobId" value={job.id} />
                      <span
                        className={cx(
                          "w-6 shrink-0 text-center font-mono text-sm tabular-nums",
                          job.score !== null && job.score >= 7 ? "text-bone" : "text-mid",
                        )}
                      >
                        {job.score ?? "—"}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm text-body">{job.title}</span>
                        <span className="block truncate text-xs text-mid">{job.company}</span>
                      </span>
                      <span className="hidden items-center gap-1.5 sm:flex">
                        {job.route && (
                          <Pill tone={job.route === "instant" ? "signal" : "neutral"}>
                            {job.route}
                          </Pill>
                        )}
                        <Pill tone="neutral">{job.status}</Pill>
                      </span>
                      <Button type="submit" variant="ghost">
                        connect
                      </Button>
                    </form>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
