import { asc, desc, eq, sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import { companies, jobs } from "@/db/schema";
import { getPollHealth } from "@/core/pipeline";
import { DashboardShell } from "@/components/shell/DashboardShell";
import { Button, Panel, Pill, cx } from "@/components/ui";
import { timeAgo } from "@/lib/format";
import { getImportReport, importReportView, type ImportReport } from "@/core/settings";
import { getPollSchedule } from "@/core/settings";
import { pollWindowState } from "@/core/poll-schedule";
import {
  addCompany,
  bulkImport,
  dismissDiscovered,
  dismissImportReport,
  promoteCompany,
  retryResolve,
  triggerPoll,
} from "../actions";
import { SteeringFacts } from "./SteeringFacts";
import { CompaniesRegister, type WatchlistCompanyRow } from "./CompaniesRegister";

export const metadata = { title: "Peregrine — Watchlist" };
export const dynamic = "force-dynamic";

/**
 * Watchlist (docs/history/DESIGN.md §10.1): companies table with inline edit, the
 * resolver-backed add flow, bulk CSV import, and the resolve_failed review
 * queue with manual entry + re-probe.
 */

interface WatchlistParams {
  added?: string;
  ats?: string;
  method?: string;
  updated?: string;
  error?: string;
  reprobe?: string;
  promoted?: string;
  dismissed?: string;
  poll?: string;
  pollError?: string;
  companies?: string;
  newjobs?: string;
  partial?: string;
}

export default async function WatchlistPage({
  searchParams,
}: {
  searchParams: Promise<WatchlistParams>;
}) {
  const params = await searchParams;
  const now = new Date();
  const db = getDb();
  const poll = await getPollHealth();
  const [importReport, schedule] = await Promise.all([getImportReport(), getPollSchedule()]);
  // The report is information, never a gate: whenever one is present, the bulk
  // import disclosure defaults open so the user can run another import
  // immediately instead of finding the form re-collapsed behind the report.
  const importView = importReportView(importReport, now);

  const rows = await db
    .select({
      company: companies,
      openJobs: sql<number>`(select count(*)::int from ${jobs} where ${jobs.companyId} = ${companies.id} and ${jobs.closedAt} is null)`,
    })
    .from(companies)
    .orderBy(asc(companies.tier), desc(companies.consecutiveFailures), asc(companies.name));

  // Watchlist table excludes feed-discovered prospects (discovered/ignored);
  // they live in their own panel until promoted.
  const unresolved = rows.filter((r) => r.company.status === "resolve_failed");
  const resolved = rows.filter(
    (r) => r.company.status === "active" || r.company.status === "paused",
  );

  // Discovered prospects (DESIGN-V2 §7): feed-surfaced companies, never polled,
  // with their fitting-job evidence. Sorted by passed-job count, then recency.
  const discoveredRaw = await db
    .select({
      company: companies,
      passedJobs: sql<number>`(select count(*)::int from ${jobs} where ${jobs.companyId} = ${companies.id} and ${jobs.filterOutcome} = 'passed')`,
      newestTitle: sql<
        string | null
      >`(select j.title from ${jobs} j where j.company_id = ${companies.id} and j.filter_outcome = 'passed' order by j.first_seen_at desc limit 1)`,
    })
    .from(companies)
    .where(eq(companies.status, "discovered"));
  const discovered = discoveredRaw.sort(
    (a, b) =>
      b.passedJobs - a.passedJobs ||
      (b.company.firstDiscoveredAt?.getTime() ?? 0) -
        (a.company.firstDiscoveredAt?.getTime() ?? 0),
  );
  const companyRows: WatchlistCompanyRow[] = resolved.map(({ company, openJobs }) => ({
    id: company.id,
    name: company.name,
    careersUrl: company.careersUrl,
    atsType: company.atsType,
    tier: company.tier,
    status: company.status as "active" | "paused",
    lastSuccessAt: company.lastSuccessAt?.toISOString() ?? null,
    openJobs,
    consecutiveFailures: company.consecutiveFailures,
    industryTags: company.industryTags,
  }));
  const managedCount = resolved.length + unresolved.length;

  // The add-company flow is an occasional action (V6.75 §F) — keep it collapsed
  // so the register is the immediate focus, but auto-open it right after a
  // related add/poll action so the user lands on the relevant form. A stale
  // import report does NOT force it open (the inner bulk section still
  // pre-expands via importView.formOpen once the panel is opened).
  const addOpen = Boolean(
    params.added || params.error || params.poll || params.pollError,
  );

  return (
    <DashboardShell
      active="watchlist"
      title="Watchlist"
      count={`${managedCount} managed · ${resolved.length} pollable · ${unresolved.length} unresolved`}
      pollAgeMinutes={poll.lastPollAgeMinutes}
    >
      <SteeringFacts
        snapshot={{
          "counts.by_status": Object.fromEntries(
            ["active", "paused", "resolve_failed", "discovered", "ignored"].map((status) => [
              status,
              rows.filter((row) => row.company.status === status).length,
            ]),
          ),
          "counts.by_tier": Object.fromEntries(
            ["A", "B", "W"].map((tier) => [
              tier,
              rows.filter((row) => row.company.tier === tier).length,
            ]),
          ),
          "resolve_failed.count": unresolved.length,
          "discovered.count": discovered.length,
          "poll.last_at":
            poll.lastPollAgeMinutes === null
              ? null
              : new Date(now.getTime() - poll.lastPollAgeMinutes * 60_000).toISOString(),
          "poll_window.active_now": pollWindowState(schedule, now).open,
        }}
      />
      <div className="flex flex-col gap-6">
        <Notices params={params} />
        {importReport && (
          <ImportReportNotice report={importReport} stale={importView.staleRunning} />
        )}

        {/* Add-company flow — collapsed by default (V6.75 §F). */}
        <Panel flush>
          <details open={addOpen} className="group">
            <summary className="flex cursor-pointer list-none select-none items-center justify-between gap-3 px-5 py-3 font-mono text-[10px] uppercase tracking-[0.16em] text-mid hover:text-body">
              <span className="flex items-center gap-2">
                <span className="text-faint transition-transform group-open:rotate-90">▸</span>
                Add company
              </span>
              <span className="text-faint">resolver auto-detects ats · manual + bulk csv</span>
            </summary>
            <div
              className="border-t px-5 py-5"
              style={{ borderColor: "var(--pg-rule-faint)" }}
            >
          <form action={addCompany} className="flex flex-col gap-3 sm:flex-row">
            <input
              name="name"
              placeholder="name (optional — helps slug probing)"
              className="rounded-[4px] border border-hairline-2 bg-black/40 px-3 py-2.5 text-sm text-body outline-none placeholder:text-faint focus:border-[rgba(231,226,216,0.32)] sm:w-56"
            />
            <input
              name="careersUrl"
              required
              placeholder="careers or ATS url…"
              className="flex-1 rounded-[4px] border border-hairline-2 bg-black/40 px-3 py-2.5 font-mono text-sm text-body outline-none placeholder:text-faint focus:border-[rgba(231,226,216,0.32)]"
            />
            <select
              name="tier"
              defaultValue="B"
              className="rounded-[4px] border border-hairline-2 bg-black/40 px-2 py-2.5 font-mono text-xs text-body outline-none focus:border-[rgba(231,226,216,0.32)]"
            >
              <option value="A">Tier A · 10m</option>
              <option value="B">Tier B · 60m</option>
              <option value="W">Tier W · 4h</option>
            </select>
            <Button type="submit" variant="primary">
              Resolve →
            </Button>
          </form>

          <details
            className="mt-4 border-t pt-3"
            open={importView.formOpen}
            style={{ borderColor: "var(--pg-rule-faint)" }}
          >
            <summary className="tlm cursor-pointer list-none select-none hover:text-mid">
              Bulk CSV import ▸
            </summary>
            <form action={bulkImport} className="mt-3 flex flex-col gap-3">
              <p className="font-mono text-xs text-faint">
                name,careers_url,tier,industry_tags,stage,notes[,ats_type,ats_slug] — header row
                required; rows without ats columns go through the resolver.
              </p>
              <input
                type="file"
                name="csvfile"
                accept=".csv,text/csv"
                className="font-mono text-[0.6875rem] text-mid file:mr-2 file:rounded-[4px] file:border file:border-hairline-2 file:bg-transparent file:px-2 file:py-1 file:font-mono file:text-[0.6875rem] file:text-mid"
              />
              <p className="tlm">or paste rows</p>
              <textarea
                name="csv"
                rows={6}
                placeholder="paste csv…"
                className="rounded-[4px] border border-hairline-2 bg-black/40 p-3 font-mono text-xs leading-relaxed text-body outline-none placeholder:text-faint focus:border-[rgba(231,226,216,0.32)]"
              />
              <Button type="submit" variant="ghost" className="self-start">
                Import
              </Button>
            </form>
            <form
              action={triggerPoll}
              className="mt-3 flex items-center gap-3 border-t pt-3"
              style={{ borderColor: "var(--pg-rule-faint)" }}
            >
              <Button type="submit" variant="ghost" className="self-start">
                Poll now
              </Button>
              <span className="tlm">
                run a poll now instead of waiting for the cron · a new company&apos;s first poll
                baselines silently
              </span>
            </form>
          </details>
            </div>
          </details>
        </Panel>

        {/* resolve_failed review queue — collapsed by default */}
        {unresolved.length > 0 && (
          <Panel
            label="Resolve queue"
            aside={<Pill tone="warn">{unresolved.length} not yet pollable</Pill>}
          >
            <details>
              <summary className="cursor-pointer list-none select-none text-xs leading-relaxed text-mid hover:text-body">
                These {unresolved.length} companies are on the watchlist but their careers pages
                aren&apos;t on an ATS the system can poll yet (custom sites, Dover, etc.), so no
                jobs flow from them. Nothing here needs routine attention — expand to supply a
                board manually if you learn one, or wait: new ATS adapters (v2) will convert
                several automatically. <span className="text-body">Expand ▸</span>
              </summary>
              <ul
                className="mt-4 flex flex-col border-t pt-4"
                style={{ borderColor: "var(--pg-rule-faint)" }}
              >
                {unresolved.map(({ company }) => (
                  <li
                    key={company.id}
                    className="border-b py-4 last:border-b-0"
                    style={{ borderColor: "var(--pg-rule-faint)" }}
                  >
                    <div className="mb-2 flex items-center gap-3">
                      <span className="text-sm text-body">{company.name}</span>
                      <a
                        href={company.careersUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="truncate font-mono text-xs text-faint hover:text-mid"
                      >
                        {company.careersUrl}
                      </a>
                    </div>
                    <form action={retryResolve} className="flex flex-wrap items-center gap-2">
                      <input type="hidden" name="id" value={company.id} />
                      <select
                        name="atsType"
                        defaultValue={company.atsType === "unknown" ? "" : company.atsType}
                        className="rounded-[4px] border border-hairline-2 bg-black/40 px-2 py-1.5 font-mono text-xs text-body outline-none focus:border-[rgba(231,226,216,0.32)]"
                      >
                        <option value="">ats…</option>
                        <option value="greenhouse">greenhouse</option>
                        <option value="lever">lever</option>
                        <option value="ashby">ashby</option>
                        <option value="breezy">breezy</option>
                        <option value="smartrecruiters">smartrecruiters</option>
                        <option value="workday">workday (tenant/wd#/site)</option>
                      </select>
                      <input
                        name="atsSlug"
                        defaultValue={company.atsSlug ?? ""}
                        placeholder="board slug"
                        className="w-44 rounded-[4px] border border-hairline-2 bg-black/40 px-2 py-1.5 font-mono text-xs text-body outline-none placeholder:text-faint focus:border-[rgba(231,226,216,0.32)]"
                      />
                      <Button type="submit" variant="ghost">
                        Save &amp; re-probe
                      </Button>
                    </form>
                  </li>
                ))}
              </ul>
            </details>
          </Panel>
        )}

        {/* Feed prospects remain available without burying the managed register. */}
        {discovered.length > 0 && (
          <details className="facet group relative overflow-hidden">
            <div className="sheen" />
            <summary className="relative flex cursor-pointer list-none select-none items-center gap-3 px-5 py-4">
              <span className="tlm">Discovered</span>
              <span className="h-px flex-1" style={{ background: "var(--pg-rule-h-left)" }} />
              <Pill tone="neutral">{discovered.length} prospects</Pill>
              <span className="font-mono text-[9px] uppercase tracking-[0.15em] text-faint transition-colors group-hover:text-mid">
                via feeds ▸
              </span>
            </summary>
            <div
              className="relative border-t px-5 pb-4 pt-4"
              style={{ borderColor: "var(--pg-rule-faint)" }}
            >
              <p className="mb-4 text-xs leading-relaxed text-mid">
                Companies a feed surfaced that you never listed — ranked by fitting-role count.
                Promote runs the resolver and adds them to the watchlist; dismiss keeps them
                from resurfacing.
              </p>
              <ul className="flex flex-col">
                {discovered.map(({ company, passedJobs, newestTitle }) => (
                  <li
                    key={company.id}
                    className="flex flex-col gap-2.5 border-b py-4 transition-colors last:border-b-0 hover:bg-[rgba(231,226,216,0.025)] sm:flex-row sm:items-center sm:justify-between"
                    style={{ borderColor: "var(--pg-rule-faint)" }}
                  >
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm text-body">{company.name}</span>
                        <Pill tone="neutral">via {company.discoveredVia ?? "feed"}</Pill>
                        <span className="font-mono text-[0.625rem] text-faint">
                          first seen{" "}
                          {company.firstDiscoveredAt
                            ? `${timeAgo(company.firstDiscoveredAt)} ago`
                            : "—"}
                        </span>
                      </div>
                      <p className="mt-1 truncate text-xs text-mid">
                        <span className="font-mono tabular-nums text-mid">{passedJobs}</span>{" "}
                        fitting {passedJobs === 1 ? "role" : "roles"}
                        {newestTitle ? (
                          <>
                            {" · newest: "}
                            <span className="text-mid">{newestTitle}</span>
                          </>
                        ) : null}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <form action={promoteCompany} className="flex items-center gap-1.5">
                        <input type="hidden" name="id" value={company.id} />
                        <select
                          name="tier"
                          defaultValue="B"
                          className="rounded-[3px] border border-hairline-2 bg-black/40 px-1.5 py-1 font-mono text-[0.625rem] text-body outline-none focus:border-[rgba(231,226,216,0.32)]"
                        >
                          <option value="A">Tier A · 10m</option>
                          <option value="B">Tier B · 60m</option>
                          <option value="W">Tier W · 4h</option>
                        </select>
                        <Button type="submit" variant="ghost">
                          Promote
                        </Button>
                      </form>
                      <form action={dismissDiscovered}>
                        <input type="hidden" name="id" value={company.id} />
                        <Button type="submit" variant="ghost">
                          Dismiss
                        </Button>
                      </form>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          </details>
        )}

        {/* Companies table */}
        <Panel
          flush
          label="Companies"
          aside={
            <span className="flex items-center gap-2">
              <Pill tone="neutral">{resolved.length} pollable companies</Pill>
              <span className="tlm">tier ↑ · failures ↓</span>
            </span>
          }
        >
          <CompaniesRegister rows={companyRows} />
        </Panel>
      </div>
    </DashboardShell>
  );
}

function Notices({ params }: { params: WatchlistParams }) {
  const notices: Array<{ tone: "ok" | "fail" | "neutral"; text: string }> = [];
  if (params.added && params.ats && params.ats !== "unresolved") {
    notices.push({
      tone: "ok",
      text: `${params.added} resolved → ${params.ats} (${params.method})`,
    });
  }
  if (params.added && params.ats === "unresolved") {
    notices.push({
      tone: "fail",
      text: `${params.added} could not be resolved — fix it in the resolve queue below`,
    });
  }
  if (params.reprobe === "ok")
    notices.push({ tone: "ok", text: `re-probe ok → ${params.ats} — company active` });
  if (params.reprobe === "failed")
    notices.push({
      tone: "fail",
      text: `re-probe failed for ${params.ats} — board did not answer`,
    });
  if (params.promoted && params.ats && params.ats !== "unresolved") {
    notices.push({
      tone: "ok",
      text: `${params.promoted} promoted → ${params.ats} (${params.method}) — now on the watchlist`,
    });
  }
  if (params.promoted && params.ats === "unresolved") {
    notices.push({
      tone: "neutral",
      text: `${params.promoted} promoted but unresolved — see the resolve queue below`,
    });
  }
  if (params.dismissed) notices.push({ tone: "neutral", text: "prospect dismissed" });
  if (params.updated) notices.push({ tone: "neutral", text: "company updated" });
  if (params.poll === "ok") {
    notices.push({
      tone: "ok",
      text:
        `poll complete — ${params.companies ?? "0"} companies polled, ${params.newjobs ?? "0"} new postings ingested` +
        (params.partial
          ? " (time budget hit — remaining companies continue on the next cron tick)"
          : ""),
    });
  }
  if (params.poll === "in_progress") {
    notices.push({
      tone: "neutral",
      text: "a poll is already running — it will pick up the new targets",
    });
  }
  if (params.pollError)
    notices.push({ tone: "fail", text: `poll failed: ${params.pollError}` });
  if (params.error) notices.push({ tone: "fail", text: params.error });
  if (notices.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5">
      {notices.map((notice, i) => (
        <p
          key={i}
          className={cx(
            "rounded-[4px] px-3 py-2 font-mono text-xs",
            // Brightness is signal (Law 3): errors reach bone, the rest recede
            // to mid — no chromatic fills.
            notice.tone === "fail"
              ? "text-bone [border:1px_solid_rgba(231,226,216,0.3)]"
              : "text-mid [border:1px_solid_rgba(231,226,216,0.14)]",
          )}
        >
          {notice.text}
        </p>
      ))}
    </div>
  );
}

/**
 * Last bulk import, fully accounted for: every row of the file lands in
 * exactly one bucket (inserted / duplicate / invalid), with the names behind
 * each removal one click away. A "running" report older than 10 minutes
 * means the import function died mid-run — surfaced loudly, with the
 * recovery path (re-upload; dedup makes it idempotent).
 */
function ImportReportNotice({ report, stale }: { report: ImportReport; stale: boolean }) {
  const startedAgo = timeAgo(new Date(report.startedAt));

  if (report.status === "running") {
    return (
      <div
        className={cx(
          "rounded-[4px] px-3 py-2 font-mono text-xs",
          stale
            ? "text-bone [border:1px_solid_rgba(231,226,216,0.3)]"
            : "text-mid [border:1px_solid_rgba(231,226,216,0.14)]",
        )}
      >
        {stale ? (
          <span>
            csv import started {startedAgo} ago and never finished — it was likely cut off
            mid-run. Rows captured before the cutoff are on the list; re-upload the same file to
            capture the rest (duplicates are skipped automatically).
          </span>
        ) : (
          <span>csv import in progress (started {startedAgo} ago) — reload to update.</span>
        )}
        <DismissImportReport />
      </div>
    );
  }

  const skippedTotal = (report.skippedByName ?? 0) + (report.skippedByUrl ?? 0);
  const invalidCount = report.invalid?.length ?? 0;
  return (
    <div className="rounded-[4px] px-3 py-2 font-mono text-xs text-mid [border:1px_solid_rgba(231,226,216,0.14)]">
      <p>
        csv import ({timeAgo(new Date(report.finishedAt ?? report.startedAt))} ago):{" "}
        {report.totalRows} rows → {report.inserted} added · {skippedTotal} duplicates skipped (
        {report.skippedByName} by name, {report.skippedByUrl} by url) · {invalidCount} invalid ·{" "}
        {report.resolved} auto-resolved · {report.resolveFailed} to resolve queue
        {report.resolveBudgetExhausted
          ? " (resolution budget hit — the poll tick keeps retrying the queue in the background)"
          : ""}
      </p>
      {(report.skippedNames?.length ?? 0) > 0 && (
        <details className="mt-1.5">
          <summary className="cursor-pointer list-none select-none text-dim hover:text-body">
            duplicates skipped ▸
          </summary>
          <p className="mt-1 text-dim">{report.skippedNames!.join(" · ")}</p>
        </details>
      )}
      {invalidCount > 0 && (
        <details className="mt-1.5">
          <summary className="cursor-pointer list-none select-none text-dim hover:text-body">
            invalid rows ▸
          </summary>
          <ul className="mt-1 text-dim">
            {report.invalid!.map((inv) => (
              <li key={inv.line}>
                line {inv.line}: {inv.message}
              </li>
            ))}
          </ul>
        </details>
      )}
      <DismissImportReport />
    </div>
  );
}

function DismissImportReport() {
  return (
    <form action={dismissImportReport} className="mt-1.5">
      <button
        type="submit"
        className="rounded-[3px] px-2 py-0.5 font-mono text-[0.625rem] uppercase tracking-wider text-faint transition-colors [border:1px_solid_rgba(231,226,216,0.14)] hover:text-body"
      >
        dismiss
      </button>
    </form>
  );
}
