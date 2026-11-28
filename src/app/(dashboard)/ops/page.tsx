import { and, asc, desc, eq, isNotNull } from "drizzle-orm";
import { getDb } from "@/db/client";
import { companies, feedSources, notifications, pollRuns } from "@/db/schema";
import { getPollHealth } from "@/core/pipeline";
import { getTimezone } from "@/core/settings";
import { getCostReport, getUsageThisWeek } from "@/llm/caps";
import { runDailyCheck } from "@/core/daily-check";
import { DashboardShell } from "@/components/shell/DashboardShell";
import { Meter, Pill, Rule, SectionHeader, cx, tempMeta, type Temp } from "@/components/ui";
import { fmtDateTime, timeAgo } from "@/lib/format";
import { updateFeedSource } from "../actions";
import { SteeringFacts } from "./SteeringFacts";
import { collectWideNetStatsLastWeek, formatWideNetLine } from "@/notify/wide-net-report";

export const metadata = { title: "Peregrine — Ops" };
export const dynamic = "force-dynamic";

/**
 * Ops (DESIGN-V3 §6) — the engine readout, faithful to the handoff prototype:
 * one console panel with four open zones parted by hairline rules —
 *   1. Pipeline flow (sensor → classifier → enrichment → digest)
 *   2. Daily Check + Company Health register
 *   3. Cost ledger + Last Alert "as sent"
 *   4. Poll Runs telemetry log
 * Stage/row luminance encodes activity; failing sources go bone.
 */

interface OpsParams {
  feedSaved?: string;
  feedError?: string;
}

export default async function OpsPage({ searchParams }: { searchParams: Promise<OpsParams> }) {
  const params = await searchParams;
  const db = getDb();
  const poll = await getPollHealth();
  const timezone = await getTimezone();
  const usage = await getUsageThisWeek();
  const cost = await getCostReport();
  const dailyCheck = await runDailyCheck();

  const runs = await db.select().from(pollRuns).orderBy(desc(pollRuns.startedAt)).limit(20);
  const feeds = await db.select().from(feedSources).orderBy(asc(feedSources.kind));
  // What the trial title terms admitted and what they cost (empty without any).
  const wideNet = await collectWideNetStatsLastWeek();

  const health = await db
    .select()
    .from(companies)
    .orderBy(desc(companies.consecutiveFailures), asc(companies.lastSuccessAt))
    .limit(60);

  const [lastDigest] = await db
    .select({ sentAt: notifications.sentAt })
    .from(notifications)
    .where(and(eq(notifications.type, "digest"), isNotNull(notifications.sentAt)))
    .orderBy(desc(notifications.sentAt))
    .limit(1);

  const [lastAlert] = await db
    .select({ sentAt: notifications.sentAt, payload: notifications.payload })
    .from(notifications)
    .where(and(eq(notifications.type, "instant"), isNotNull(notifications.sentAt)))
    .orderBy(desc(notifications.sentAt))
    .limit(1);

  const failing = health.filter((c) => c.consecutiveFailures > 0);
  const sensorLive = poll.lastPollAgeMinutes !== null && poll.lastPollAgeMinutes <= 30;
  const pct = (used: number, cap: number) => Math.min(100, Math.round((used / cap) * 100));

  // ---- Pipeline stages ----
  const stages: StageVM[] = [
    {
      label: "SENSOR",
      kind: "",
      big: poll.lastPollAgeMinutes === null ? "—" : String(Math.round(poll.lastPollAgeMinutes)),
      bigSub: poll.lastPollAgeMinutes === null ? "no runs" : "m ago",
      temp: sensorLive ? "active" : "dormant",
      bright: false,
      foot: `${poll.lastRunErrors} errors${poll.lastRunErrorRate !== null ? ` · ${Math.round(poll.lastRunErrorRate * 100)}%` : ""}`,
      hasNext: true,
    },
    {
      label: "CLASSIFIER",
      kind: "THIS WEEK",
      big: String(usage.classifier.used),
      bigSub: `/ ${usage.classifier.cap}`,
      temp: usage.classifier.used > 0 ? "active" : "stirring",
      bright: false,
      meterPct: pct(usage.classifier.used, usage.classifier.cap),
      hasNext: true,
    },
    {
      label: "ENRICHMENT",
      kind: "THIS WEEK",
      big: String(usage.enrichment.used),
      bigSub: `/ ${usage.enrichment.cap}`,
      temp: "active",
      bright: usage.enrichment.used > 0,
      meterPct: pct(usage.enrichment.used, usage.enrichment.cap),
      hasNext: true,
    },
    {
      label: "DIGEST",
      kind: "",
      big: lastDigest?.sentAt ? timeAgo(lastDigest.sentAt) : "—",
      bigSub: "ago",
      temp: "stirring",
      bright: false,
      foot: "last sent · daily · 14:00 UTC",
      hasNext: false,
    },
  ];

  const status = (
    <>
      <span
        className={cx(
          "size-1.5 shrink-0 rounded-full",
          sensorLive ? "bg-body pulse signal-glow" : "border border-dim bg-transparent",
        )}
      />
      <span className="hidden whitespace-nowrap font-mono text-[9.5px] tracking-[0.2em] text-muted sm:inline">
        {dailyCheck.pollingPaused
          ? "PAUSED · OUTSIDE WINDOW"
          : sensorLive
            ? "SYSTEM ACTIVE"
            : "IDLE"}
      </span>
    </>
  );

  return (
    <DashboardShell
      active="ops"
      title="Ops"
      sub="PIPELINE · ECONOMY · TELEMETRY"
      pollAgeMinutes={poll.lastPollAgeMinutes}
      status={status}
      headerRight={
        <span className="hidden self-end whitespace-nowrap font-mono text-[9px] uppercase tracking-[0.15em] text-dim sm:inline">
          heartbeat · slack · 22:00 {timezone}
        </span>
      }
    >
      <SteeringFacts
        snapshot={{
          "last_run.summary": {
            started_at: runs[0]?.startedAt.toISOString() ?? null,
            jobs_new: runs[0]?.jobsNew ?? 0,
            errors: runs[0]?.errors.length ?? 0,
          },
          "errors.recent_count": runs
            .slice(0, 20)
            .reduce((total, run) => total + run.errors.length, 0),
          "usage.this_week": {
            classifier: { used: usage.classifier.used, cap: usage.classifier.cap },
            enrichment: { used: usage.enrichment.used, cap: usage.enrichment.cap },
          },
          "health.status":
            poll.lastPollAgeMinutes === null
              ? "idle"
              : poll.lastRunErrors > 0
                ? "degraded"
                : "healthy",
        }}
      />
      {(params.feedSaved || params.feedError) && (
        <p
          className={cx(
            "mb-5 rounded-[4px] px-3 py-2 font-mono text-xs",
            params.feedError
              ? "text-bone [border:1px_solid_rgba(231,226,216,0.3)]"
              : "text-mid [border:1px_solid_rgba(231,226,216,0.14)]",
          )}
        >
          {params.feedError ?? "feed source updated"}
        </p>
      )}

      <section className="facet relative overflow-hidden">
        <div className="sheen" />

        {/* ZONE 1 — Pipeline */}
        <div className="relative px-7 pb-6 pt-6">
          <SectionHeader label="Pipeline" sub="SENSOR → CLASSIFIER → ENRICHMENT → DIGEST" />
          <div className="mt-5 flex gap-8">
            {stages.map((s) => (
              <Stage key={s.label} s={s} />
            ))}
          </div>
        </div>

        <Rule />

        {/* ZONE 2 + 3 — Daily Check + Health  |  Cost + Last Alert */}
        <div className="relative flex flex-col lg:flex-row">
          <div className="min-w-0 flex-[1.05] px-7 py-6">
            <SectionHeader
              label="Daily check"
              right={
                <Pill
                  tone={
                    dailyCheck.pollingPaused
                      ? "neutral"
                      : dailyCheck.status === "green"
                        ? "ok"
                        : dailyCheck.status === "red"
                          ? "fail"
                          : "warn"
                  }
                >
                  {dailyCheck.pollingPaused ? "paused" : dailyCheck.status}
                </Pill>
              }
            />
            <div className="mt-4 max-w-[560px] text-[13px] leading-[1.62] text-mid">
              {dailyCheck.status === "green" || dailyCheck.pollingPaused ? (
                <>
                  {dailyCheck.pollingPaused
                    ? "Polling paused — outside the business-hours window. "
                    : "On cadence. "}
                  <span className="text-body">{dailyCheck.stats.runs}</span> poll runs in the
                  last 24h. Heartbeat posts to Slack daily at ~22:00 {timezone}.
                </>
              ) : (
                <ul className="flex flex-col gap-1.5">
                  {dailyCheck.redIssues.map((issue, i) => (
                    <li key={`r${i}`} className="font-mono text-xs text-bone">
                      {issue}
                    </li>
                  ))}
                  {dailyCheck.orangeIssues.map((issue, i) => (
                    <li key={`o${i}`} className="font-mono text-xs text-text-2">
                      {issue}
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="mt-5 flex flex-wrap gap-x-10 gap-y-6">
              <Stat label="New jobs 24h" value={dailyCheck.stats.jobsNew} />
              <Stat
                label="Escalated 24h"
                value={dailyCheck.stats.escalated}
                bright={dailyCheck.stats.escalated > 0}
              />
              <Stat label="Digested 24h" value={dailyCheck.stats.digested} />
              <Stat label="Stale-gated 24h" value={dailyCheck.stats.staleGated} />
              <Stat
                label="Oldest alert"
                value={
                  dailyCheck.stats.oldestAlertAgeHours === null
                    ? "—"
                    : `~${dailyCheck.stats.oldestAlertAgeHours}h`
                }
              />
            </div>

            <div className="mb-1 mt-9">
              <SectionHeader
                label="Company health"
                right={
                  failing.length > 0 ? (
                    <span className="font-mono text-[8.5px] uppercase tracking-[0.2em] text-bone">
                      {failing.length} failing
                    </span>
                  ) : (
                    <span className="tlm">all clear</span>
                  )
                }
              />
            </div>
            <div className="max-h-[420px] overflow-y-auto">
              {health.map((c) => {
                const fail = c.consecutiveFailures > 0 || c.status === "resolve_failed";
                const paused = c.status === "paused";
                return (
                  <div
                    key={c.id}
                    className="flex items-center gap-3.5 border-b py-2.5"
                    style={{ borderColor: "var(--pg-rule-faint)", opacity: paused ? 0.55 : 1 }}
                  >
                    <span
                      className="size-1.5 shrink-0 rounded-full"
                      style={{
                        background: fail
                          ? "var(--color-bone)"
                          : paused
                            ? "var(--color-fainter)"
                            : "#5c6361",
                        boxShadow: fail ? "var(--pg-dot-glow-fail)" : "none",
                      }}
                    />
                    <span
                      className="min-w-0 flex-1 truncate text-[13.5px]"
                      style={{
                        color: fail
                          ? "var(--color-bone)"
                          : paused
                            ? "var(--color-dim)"
                            : "#a39e92",
                      }}
                    >
                      {c.name}
                    </span>
                    <span className="w-[90px] flex-none font-mono text-[9px] uppercase tracking-[0.08em] text-dim">
                      {c.atsType}
                    </span>
                    <span
                      className="w-16 flex-none text-right font-mono text-[10.5px]"
                      style={{ color: fail ? "var(--color-body)" : "var(--color-dim)" }}
                    >
                      {c.lastSuccessAt ? timeAgo(c.lastSuccessAt) : "never"}
                    </span>
                    <span
                      className="w-7 flex-none text-right font-mono text-[11px] tabular-nums"
                      style={{ color: fail ? "var(--color-bone)" : "var(--color-faint)" }}
                    >
                      {c.consecutiveFailures > 0 ? c.consecutiveFailures : "·"}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>

          <Rule vertical className="hidden lg:block" />

          <div className="min-w-0 flex-1 px-7 py-6">
            <SectionHeader label="Cost" sub="ESTIMATED · LIST PRICING" />
            <div className="mt-4">
              <div
                className="flex items-center border-b px-0.5 pb-2.5"
                style={{ borderColor: "rgba(231,226,216,0.06)" }}
              >
                <LedgerHead className="flex-[1.4]">Kind</LedgerHead>
                <LedgerHead className="flex-[0.8] text-right">Calls</LedgerHead>
                <LedgerHead className="flex-[1.3] text-right">Tok I/O</LedgerHead>
                <LedgerHead className="flex-1 text-right">Week</LedgerHead>
                <LedgerHead className="flex-1 text-right">Month</LedgerHead>
              </div>
              {cost.monthToDate.map((row) => {
                const today = cost.thisWeek.find((t) => t.kind === row.kind);
                return (
                  <div
                    key={row.kind}
                    className="flex items-center border-b px-0.5 py-3 font-mono text-[11px] tabular-nums"
                    style={{ borderColor: "var(--pg-rule-faint)" }}
                  >
                    <span className="flex-[1.4] uppercase tracking-[0.05em] text-text-2">
                      {row.kind}
                    </span>
                    <span className="flex-[0.8] text-right text-muted">{row.calls}</span>
                    <span className="flex-[1.3] text-right text-[10px] text-dim">
                      {(row.tokensIn / 1000).toFixed(1)}k / {(row.tokensOut / 1000).toFixed(1)}k
                    </span>
                    <span className="flex-1 text-right text-mid">
                      ${(today?.costUsd ?? 0).toFixed(3)}
                    </span>
                    <span className="flex-1 text-right text-text-2">
                      ${row.costUsd.toFixed(3)}
                    </span>
                  </div>
                );
              })}
              <div className="flex items-center px-0.5 pt-3 font-mono tabular-nums">
                <span className="flex-[1.4] text-[11px] uppercase tracking-[0.08em] text-bone">
                  total
                </span>
                <span className="flex-[0.8]" />
                <span className="flex-[1.3]" />
                <span className="flex-1 text-right text-[12px] text-body">
                  ${cost.thisWeekTotalUsd.toFixed(3)}
                </span>
                <span className="flex-1 text-right text-[13px] text-bone">
                  ${cost.monthTotalUsd.toFixed(2)}
                </span>
              </div>
            </div>

            <div className="mb-4 mt-9">
              <SectionHeader
                label="Last alert"
                sub="AS SENT"
                right={
                  lastAlert?.sentAt ? (
                    <span className="tlm">{timeAgo(lastAlert.sentAt)} ago</span>
                  ) : undefined
                }
              />
            </div>
            {lastAlert?.payload ? (
              <AlertCard payload={lastAlert.payload} />
            ) : (
              <p className="text-sm text-mid">No instant alerts sent yet.</p>
            )}
          </div>
        </div>

        <Rule />

        {/* ZONE 4 — Poll runs (log detail, collapsed by default per V6.75 §E) */}
        <details className="group relative px-7 pb-6 pt-6">
          <summary className="flex cursor-pointer list-none select-none items-center gap-3">
            <span className="text-faint transition-transform group-open:rotate-90">▸</span>
            <span className="font-mono text-[9.5px] uppercase tracking-[0.25em] text-mid">
              Poll runs
            </span>
            <span className="font-mono text-[8px] uppercase tracking-[0.15em] text-faint">
              latest 20 · times {timezone}
            </span>
            <span className="h-px flex-1" style={{ background: "var(--pg-rule-h-left)" }} />
            {runs[0] && (
              <span className="font-mono text-[9px] tracking-[0.04em] text-dim">
                last {fmtDateTime(runs[0].startedAt, timezone)} ·{" "}
                <span className={runs[0].jobsNew > 0 ? "text-bone" : "text-dim"}>
                  {runs[0].jobsNew} new
                </span>{" "}
                ·{" "}
                <span className={runs[0].errors.length > 0 ? "text-bone" : "text-dim"}>
                  {runs[0].errors.length} err
                </span>
              </span>
            )}
          </summary>
          <div className="mt-4 overflow-x-auto">
            <div className="min-w-[880px]">
              <div
                className="flex items-center gap-2.5 border-b px-1.5 pb-2.5"
                style={{ borderColor: "rgba(231,226,216,0.06)" }}
              >
                <RunHead className="w-[104px]">Started</RunHead>
                <RunHead className="w-[58px] text-right">Dur</RunHead>
                <RunHead className="w-[42px] text-right">Due</RunHead>
                <RunHead className="w-[56px] text-right">Polled</RunHead>
                <RunHead className="w-[64px] text-right">Seen</RunHead>
                <RunHead className="w-[42px] text-right">New</RunHead>
                <RunHead className="flex-1 text-right">Feed d/p</RunHead>
                <RunHead className="flex-1 text-right">Feed new</RunHead>
                <RunHead className="flex-1 text-right">Backfill e/c</RunHead>
                <RunHead className="flex-1 text-right">LLM c/e</RunHead>
                <RunHead className="w-[44px] text-right">Err</RunHead>
              </div>
              {runs.map((run) => {
                const duration =
                  run.finishedAt && run.startedAt
                    ? `${((run.finishedAt.getTime() - run.startedAt.getTime()) / 1000).toFixed(1)}s`
                    : "—";
                const fired = run.companiesPolled > 0 || run.feedsPolled > 0;
                const cell = fired ? "text-mid" : "text-[#4f514f]";
                return (
                  <div
                    key={run.id}
                    className="flex items-center gap-2.5 border-b px-1.5 py-2.5 font-mono text-[10px] tabular-nums"
                    style={{
                      borderColor: "rgba(231,226,216,0.035)",
                      background: fired ? "rgba(231,226,216,0.018)" : "transparent",
                    }}
                  >
                    <span className={cx("w-[104px]", fired ? "text-body" : "text-[#67685f]")}>
                      {fmtDateTime(run.startedAt, timezone)}
                    </span>
                    <span className={cx("w-[58px] text-right", cell)}>{duration}</span>
                    <span className={cx("w-[42px] text-right", cell)}>{run.companiesDue}</span>
                    <span className={cx("w-[56px] text-right", cell)}>
                      {run.companiesPolled}
                    </span>
                    <span
                      className={cx(
                        "w-[64px] text-right",
                        fired ? "text-bone" : "text-[#4f514f]",
                      )}
                    >
                      {run.jobsSeen.toLocaleString()}
                    </span>
                    <span
                      className={cx(
                        "w-[42px] text-right",
                        run.jobsNew > 0 ? "text-bone" : cell,
                      )}
                    >
                      {run.jobsNew}
                    </span>
                    <span className={cx("flex-1 text-right", cell)}>
                      {run.feedsDue}/{run.feedsPolled}
                    </span>
                    <span
                      className={cx(
                        "flex-1 text-right",
                        run.jobsNewFeed > 0 ? "text-bone" : cell,
                      )}
                    >
                      {run.jobsNewFeed}
                    </span>
                    <span className={cx("flex-1 text-right", cell)}>
                      {run.backfilledEnrichments}/{run.backfilledClassifications}
                    </span>
                    <span className={cx("flex-1 text-right", cell)}>
                      {run.llmCallsClassifier}/{run.llmCallsEnrichment}
                    </span>
                    <span
                      className={cx(
                        "w-[44px] text-right",
                        run.errors.length > 0 ? "text-bone" : "text-[#4f514f]",
                      )}
                    >
                      {run.errors.length === 0 ? (
                        "0"
                      ) : (
                        <details>
                          <summary className="cursor-pointer list-none">
                            {run.errors.length} ▸
                          </summary>
                          <ul className="mt-2 flex flex-col gap-1 text-left text-[9px] text-mid">
                            {run.errors.map((error, i) => (
                              <li key={i}>
                                {error.companyId?.startsWith("feed:") ? "[feed] " : ""}
                                {error.message.slice(0, 120)}
                              </li>
                            ))}
                          </ul>
                        </details>
                      )}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        </details>
      </section>

      {/* Feed sources — a quieter management section */}
      <FeedSources feeds={feeds} wideNetLine={wideNet.admitted > 0 ? formatWideNetLine(wideNet) : null} />
    </DashboardShell>
  );
}

interface StageVM {
  label: string;
  kind: string;
  big: string;
  bigSub: string;
  temp: Temp;
  bright: boolean;
  meterPct?: number;
  foot?: string;
  hasNext: boolean;
}

function Stage({ s }: { s: StageVM }) {
  const m = tempMeta(s.temp);
  return (
    <div
      className="relative min-w-0 flex-1 rounded-[9px] p-4"
      style={{ background: `linear-gradient(165deg, ${m.wash}, transparent 72%)` }}
    >
      <div className="flex items-center gap-2">
        <span
          className="size-1.5 shrink-0 rounded-full"
          style={{ background: m.dot, boxShadow: m.dotGlow }}
        />
        <span
          className="font-mono text-[9px] uppercase tracking-[0.25em]"
          style={{ color: m.text }}
        >
          {s.label}
        </span>
        <span className="flex-1" />
        {s.kind && (
          <span className="font-mono text-[8px] tracking-[0.15em] text-faint">{s.kind}</span>
        )}
      </div>
      <div className="mt-4 flex items-baseline gap-1.5">
        <span
          className="font-mono text-[30px] font-medium leading-[0.9]"
          style={{ color: s.bright ? "var(--color-bone)" : m.text }}
        >
          {s.big}
        </span>
        <span className="font-mono text-[11px] text-dim">{s.bigSub}</span>
      </div>
      {s.meterPct != null && (
        <Meter
          pct={s.meterPct}
          fill={s.bright ? "var(--color-body)" : "var(--color-muted)"}
          className="mt-4"
        />
      )}
      {s.foot && <div className="mt-3.5 font-mono text-[9.5px] text-dim">{s.foot}</div>}
      {s.hasNext && (
        <span className="absolute right-[-19px] top-1/2 -translate-y-1/2 text-[13px] text-faint">
          ▸
        </span>
      )}
    </div>
  );
}

function Stat({
  label,
  value,
  bright = false,
}: {
  label: string;
  value: React.ReactNode;
  bright?: boolean;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="font-mono text-[8px] uppercase tracking-[0.18em] text-faint">
        {label}
      </span>
      <span
        className="font-mono text-[21px] leading-[0.9] tabular-nums"
        style={{ color: bright ? "var(--color-bone)" : "var(--color-dim)" }}
      >
        {value}
      </span>
    </div>
  );
}

function LedgerHead({
  className,
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <span
      className={cx("font-mono text-[8px] uppercase tracking-[0.15em] text-faint", className)}
    >
      {children}
    </span>
  );
}
function RunHead({ className, children }: { className?: string; children: React.ReactNode }) {
  return (
    <span
      className={cx(
        "flex-none font-mono text-[8px] uppercase tracking-[0.12em] text-faint",
        className,
      )}
    >
      {children}
    </span>
  );
}

/**
 * The stored Slack Block Kit payload (the exact JSON that was sent), rendered as
 * a raised blended "as sent" card — bone header, mono context, body, actions.
 */
function AlertCard({ payload }: { payload: unknown }) {
  const message = (payload as { message?: { blocks?: unknown[] } })?.message;
  if (!message?.blocks) return <p className="text-sm text-mid">payload unavailable</p>;

  return (
    <div
      className="relative overflow-hidden rounded-[11px]"
      style={{
        background: "linear-gradient(160deg,#2a2f31,#202425)",
        boxShadow: "0 11px 26px rgba(0,0,0,0.46)",
      }}
    >
      <span
        className="absolute inset-x-4 top-0 h-px"
        style={{
          background: "linear-gradient(90deg,transparent,rgba(231,226,216,0.22),transparent)",
        }}
      />
      <div className="flex flex-col gap-3 p-[18px]">
        {(message.blocks as Array<Record<string, unknown>>).map((block, i) => {
          if (block.type === "header") {
            return (
              <p
                key={i}
                className="font-serif text-[19px] font-medium leading-[1.15] text-bone"
              >
                {(block.text as { text?: string })?.text ?? ""}
              </p>
            );
          }
          if (block.type === "context") {
            const elements = (block.elements as Array<{ text?: string }>) ?? [];
            return (
              <p key={i} className="font-mono text-[9px] tracking-[0.04em] text-muted">
                {elements.map((e) => e.text).join("  ·  ")}
              </p>
            );
          }
          if (block.type === "section") {
            const text = (block.text as { text?: string })?.text ?? "";
            return (
              <p
                key={i}
                className="whitespace-pre-wrap text-[12.5px] leading-[1.6] text-[#a39e92]"
              >
                {text.replace(/\*([^*]+)\*/g, "$1")}
              </p>
            );
          }
          if (block.type === "actions") {
            const elements =
              (block.elements as Array<{ text?: { text?: string }; url?: string }>) ?? [];
            return (
              <div key={i} className="flex flex-wrap gap-2.5">
                {elements.map((button, j) => {
                  const className = cx(
                    "rounded-[4px] px-4 py-2 font-mono text-[9.5px] uppercase tracking-[0.18em]",
                    j === 0 ? "pg-btn pg-btn-primary" : "pg-btn pg-btn-ghost",
                  );
                  return button.url ? (
                    <a
                      key={j}
                      href={button.url}
                      target="_blank"
                      rel="noreferrer"
                      className={className}
                    >
                      {button.text?.text}
                    </a>
                  ) : (
                    <span key={j} aria-disabled="true" className={cx(className, "opacity-50")}>
                      {button.text?.text ?? "Unavailable action"}
                    </span>
                  );
                })}
              </div>
            );
          }
          return null;
        })}
      </div>
    </div>
  );
}

const FIELD =
  "rounded-[3px] border border-hairline-2 bg-black/40 px-2 py-1.5 font-mono text-xs text-body outline-none placeholder:text-faint focus:border-[rgba(231,226,216,0.32)]";

function FeedSources({
  feeds,
  wideNetLine,
}: {
  feeds: (typeof feedSources.$inferSelect)[];
  wideNetLine: string | null;
}) {
  return (
    <section className="facet relative mt-6 overflow-hidden">
      <div className="sheen" />
      <div className="relative px-7 pb-6 pt-6">
        <SectionHeader
          label="Feed sources"
          right={
            feeds.length === 0 ? (
              <span className="tlm">none configured</span>
            ) : (
              <Pill tone="neutral">{feeds.filter((f) => f.enabled).length} enabled</Pill>
            )
          }
        />
        {wideNetLine && <p className="mt-3 font-mono text-[11px] leading-relaxed text-mid">{wideNetLine}</p>}
        {feeds.length === 0 ? (
          <p className="mt-4 text-sm text-mid">
            No feed sources yet. Run{" "}
            <span className="font-mono text-mid">npm run seed:feeds</span> to add the default
            sources (TheirStack stays disabled until an API key is set).
          </p>
        ) : (
          <ul className="mt-2">
            {feeds.map((feed) => {
              const q = feed.query ?? { titles: [] };
              const titles = q.titles ?? [];
              const managed = q.managed === true;
              const cur = feed.cursor as {
                discoveredAtAfter?: string;
                datePostedAfter?: string;
                highWater?: string;
              } | null;
              const cursorAt = cur?.discoveredAtAfter ?? cur?.datePostedAfter ?? cur?.highWater ?? null;
              const isTheirStack = feed.kind === "theirstack";
              const readsPages = feed.kind === "remoterocketship";
              return (
                <li
                  key={feed.id}
                  className="border-b py-4"
                  style={{ borderColor: "var(--pg-rule-faint)" }}
                >
                  <div className="flex flex-wrap items-center gap-3">
                    <span
                      className="size-1.5 rounded-full"
                      style={{ background: feed.enabled ? "#5c6361" : "var(--color-fainter)" }}
                    />
                    <span className="text-sm text-body">{feed.displayName}</span>
                    <span className="font-mono text-[9px] uppercase tracking-[0.12em] text-faint">
                      {feed.kind}
                    </span>
                    <Pill tone={feed.enabled ? "ok" : "neutral"}>
                      {feed.enabled ? "enabled" : "disabled"}
                    </Pill>
                    <Pill tone="neutral">{managed ? "from policy" : "hand-edited"}</Pill>
                    <span className="font-mono text-[10.5px] text-dim">
                      every {feed.intervalMinutes}m
                    </span>
                    {feed.consecutiveFailures > 0 && (
                      <Pill tone={feed.consecutiveFailures >= 10 ? "fail" : "warn"}>
                        {feed.consecutiveFailures} fails
                      </Pill>
                    )}
                  </div>
                  <div className="mt-2 flex flex-wrap gap-x-5 gap-y-1 font-mono text-[10.5px] text-faint">
                    <span>
                      last success:{" "}
                      {feed.lastSuccessAt ? `${timeAgo(feed.lastSuccessAt)} ago` : "never"}
                    </span>
                    <span>
                      last fetch:{" "}
                      {feed.lastFetchedAt ? `${timeAgo(feed.lastFetchedAt)} ago` : "never"}
                    </span>
                    <span>
                      cursor: {cursorAt ? `≤ ${timeAgo(new Date(cursorAt))} ago` : "fresh"}
                    </span>
                    {titles.length === 0 && (q.titlePatterns ?? []).length === 0 && (
                      <span>no titles configured: not polled</span>
                    )}
                    {readsPages && (q.pages ?? []).length === 0 && <span>no pages configured: not polled</span>}
                  </div>
                  <details className="group mt-3">
                    <summary className="tlm cursor-pointer list-none select-none hover:text-mid">
                      <span className="text-faint transition-transform group-open:inline-block group-open:rotate-90">
                        ▸
                      </span>{" "}
                      Edit query &amp; schedule
                    </summary>
                    <form action={updateFeedSource} className="mt-3 flex flex-wrap items-end gap-2">
                      <input type="hidden" name="id" value={feed.id} />
                      <label className="flex flex-col gap-1">
                        <span className="tlm">state</span>
                        <select name="enabled" defaultValue={feed.enabled ? "true" : "false"} className={FIELD}>
                          <option value="true">enabled</option>
                          <option value="false">disabled</option>
                        </select>
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="tlm">interval (min)</span>
                        <input
                          name="intervalMinutes"
                          type="number"
                          min={1}
                          defaultValue={feed.intervalMinutes}
                          className={cx(FIELD, "w-24")}
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="tlm">targeting</span>
                        <select
                          name="managed"
                          defaultValue={managed ? "true" : "false"}
                          title="From policy: titles, excludes and location follow the filter policy and are regenerated when it changes. Editing a targeting field below makes the row hand-edited."
                          className={FIELD}
                        >
                          <option value="true">from filter policy</option>
                          <option value="false">hand-edited</option>
                        </select>
                      </label>
                      <label className="flex min-w-[240px] flex-1 basis-full flex-col gap-1">
                        <span className="tlm">titles include (comma or newline)</span>
                        <input
                          name="titles"
                          defaultValue={titles.join(", ")}
                          placeholder="data scientist, machine learning engineer…"
                          className={FIELD}
                        />
                      </label>
                      {readsPages && (
                        <label className="flex min-w-[240px] flex-1 basis-full flex-col gap-1">
                          <span className="tlm">pages (one path or URL per line)</span>
                          <textarea
                            name="pages"
                            rows={2}
                            defaultValue={(q.pages ?? []).join("\n")}
                            placeholder="/jobs/<category>/"
                            className={FIELD}
                          />
                        </label>
                      )}
                      {isTheirStack && (
                        <>
                          <label className="flex min-w-[240px] flex-1 basis-full flex-col gap-1">
                            <span className="tlm">
                              title patterns (one regex per line; replace the titles in the request, regenerated when only the titles change)
                            </span>
                            <textarea
                              name="titlePatterns"
                              rows={2}
                              defaultValue={(q.titlePatterns ?? []).join("\n")}
                              placeholder="\\bdata\\s+scientist\\b"
                              className={FIELD}
                            />
                          </label>
                          <label className="flex min-w-[240px] flex-1 basis-full flex-col gap-1">
                            <span className="tlm">titles exclude (comma or newline)</span>
                            <input
                              name="titleExclude"
                              defaultValue={(q.titleExclude ?? []).join(", ")}
                              placeholder="intern, director…"
                              className={FIELD}
                            />
                          </label>
                          <label className="flex min-w-[240px] flex-1 basis-full flex-col gap-1">
                            <span className="tlm">exclude patterns (one regex per line)</span>
                            <textarea
                              name="titleExcludePatterns"
                              rows={2}
                              defaultValue={(q.titleExcludePatterns ?? []).join("\n")}
                              className={FIELD}
                            />
                          </label>
                          <label className="flex flex-col gap-1">
                            <span className="tlm">industry ids required (LinkedIn)</span>
                            <input
                              name="industryIds"
                              defaultValue={(q.industryIds ?? []).join(", ")}
                              title="Optional allow-list of LinkedIn industry codes. Empty: no industry requirement (the policy's deny-list, if any, still applies)."
                              className={cx(FIELD, "w-40")}
                            />
                          </label>
                          <label className="flex flex-col gap-1">
                            <span className="tlm">credit budget / cycle</span>
                            <input
                              name="creditBudget"
                              type="number"
                              min={1}
                              defaultValue={q.creditBudget ?? 15}
                              title="Max jobs fetched per cycle across all passes — 1 credit per job returned"
                              className={cx(FIELD, "w-28")}
                            />
                          </label>
                          <label className="flex flex-col gap-1">
                            <span className="tlm">onsite backfill</span>
                            <select
                              name="onsiteBackfill"
                              defaultValue={q.onsiteBackfill ? "true" : "false"}
                              title="Spend leftover budget on pure-onsite only after remote + hybrid are exhausted (never when remote is required)"
                              className={FIELD}
                            >
                              <option value="false">off (remote + hybrid)</option>
                              <option value="true">on (add onsite)</option>
                            </select>
                          </label>
                        </>
                      )}
                      <button type="submit" className="pg-btn pg-btn-ghost">
                        Save
                      </button>
                    </form>
                  </details>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
