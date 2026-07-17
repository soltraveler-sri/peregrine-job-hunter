import Link from "next/link";
import { notFound } from "next/navigation";
import { desc, eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { companies, enrichments, jobs, letterConversations, letterDrafts } from "@/db/schema";
import { getPollHealth } from "@/core/pipeline";
import { modelLabel } from "@/core/letter-workspace";
import { DashboardShell } from "@/components/shell/DashboardShell";
import {
  Button,
  Pill,
  Rule,
  ScoreNumeral,
  SectionHeader,
  Telemetry,
  Verdict,
  cx,
} from "@/components/ui";
import { CopyButton } from "@/components/ui/CopyButton";
import { fmtComp, stripHtml, timeAgo } from "@/lib/format";
import { SafeMarkdown } from "@/lib/safe-markdown";
import { setJobStatus, setJobTrackStatusFromDetail } from "../../actions";
import { FUNNEL_STAGES, funnelStage } from "../../intercepts/opportunity";
import { SteeringFacts } from "./SteeringFacts";

export const metadata = { title: "Peregrine — Target" };
export const dynamic = "force-dynamic";

/**
 * Opportunity detail (DESIGN-V3 §5.4) — the locked target, opened from an
 * Intercepts card or a Slack deep-link. Hero score numeral with acquisition
 * rings, the enrichment rationale and any attached workspace letter,
 * normalization provenance, the posting, and the triage action bar.
 */

export default async function JobPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ updated?: string; trackUpdated?: string; error?: string }>;
}) {
  const { id } = await params;
  const { updated, trackUpdated, error } = await searchParams;
  const db = getDb();
  const poll = await getPollHealth();

  const [job] = await db.select().from(jobs).where(eq(jobs.id, id)).limit(1);
  if (!job) notFound();

  const [company] = await db
    .select()
    .from(companies)
    .where(eq(companies.id, job.companyId))
    .limit(1);
  const [enrichment] = await db
    .select()
    .from(enrichments)
    .where(eq(enrichments.jobId, job.id))
    .orderBy(desc(enrichments.createdAt))
    .limit(1);

  const description = stripHtml(job.descriptionHtml).slice(0, 12_000);
  const score = enrichment?.score ?? null;

  // The attached-letter slot (§2.F): a workspace draft shows its provenance in
  // the cover-letter region; otherwise the region invites drafting one.
  const [attached] = await db
    .select({
      source: letterDrafts.source,
      content: letterDrafts.content,
      approvedAt: letterDrafts.approvedAt,
      conversationId: letterDrafts.conversationId,
    })
    .from(letterDrafts)
    .where(eq(letterDrafts.jobId, job.id))
    .limit(1);
  const workspaceAttached = attached?.source === "workspace" ? attached : null;
  let workspaceModel: string | null = null;
  if (workspaceAttached?.conversationId) {
    const [conversation] = await db
      .select({ model: letterConversations.model })
      .from(letterConversations)
      .where(eq(letterConversations.id, workspaceAttached.conversationId))
      .limit(1);
    workspaceModel = conversation?.model ?? null;
  }
  const letterPreview = workspaceAttached
    ? workspaceAttached.content.split("\n").find((line) => line.trim())?.trim() ?? ""
    : "";

  return (
    <DashboardShell
      active="intercepts"
      title="Target"
      sub={company?.name?.toUpperCase()}
      pollAgeMinutes={poll.lastPollAgeMinutes}
    >
      <SteeringFacts
        snapshot={{
          "job.id": job.id,
          "job.title": job.title,
          "job.company": company?.name ?? null,
          "job.score": score,
          "job.status": job.status,
          "job.track_status": job.trackStatus,
          "job.route": job.route,
          "job.apply_url_present": Boolean(job.applyUrl),
        }}
      />
      <div className="mb-4 flex items-center justify-between">
        <Link href="/intercepts" className="tlm transition-colors hover:text-mid">
          ← Intercepts
        </Link>
        <span className="flex items-center gap-2">
          {updated && <Pill tone="signal">marked {updated}</Pill>}
          {trackUpdated && <Pill tone="signal">funnel: {trackUpdated}</Pill>}
          {error && <Pill tone="fail">{error}</Pill>}
        </span>
      </div>

      <section className="facet relative overflow-hidden">
        <div className="sheen" />
        <div className="relative px-7 pb-7 pt-7">
          {/* Hero */}
          <div className="flex flex-wrap items-start gap-x-8 gap-y-5">
            <ScoreNumeral score={score} size={96} showMeta={false} />
            <div className="min-w-0 flex-1 pt-2">
              <Verdict score={score} />
              <h1 className="mt-3 font-serif text-[30px] font-medium leading-[1.1] text-platinum">
                {job.title}
              </h1>
              <p className="mt-1.5 text-sm text-mid">{company?.name}</p>
            </div>
            <div className="flex flex-col items-end gap-2">
              {job.applyUrl ? (
                <Button href={job.applyUrl} variant="primary" target="_blank" rel="noreferrer">
                  Apply ↗
                </Button>
              ) : (
                <Button variant="primary" disabled title="No application URL is available">
                  Apply unavailable
                </Button>
              )}
              <div className="flex gap-2">
                {(["applied", "dismissed", "archived"] as const).map((status) => (
                  <form key={status} action={setJobStatus}>
                    <input type="hidden" name="jobId" value={job.id} />
                    {/* Clicking the active state reverts to "new" — a mis-click
                        must never be permanent. */}
                    <input
                      type="hidden"
                      name="status"
                      value={job.status === status ? "new" : status}
                    />
                    <button
                      type="submit"
                      title={job.status === status ? "Click to revert to new" : undefined}
                      className={cx(
                        "cursor-pointer rounded-[3px] px-3 py-2 font-mono text-[9.5px] uppercase tracking-[0.18em] transition-colors",
                        job.status === status
                          ? "text-bone [border:1px_solid_rgba(231,226,216,0.32)]"
                          : "text-muted [border:1px_solid_rgba(231,226,216,0.14)] hover:text-body",
                      )}
                    >
                      {status === job.status ? `✓ ${status}` : status}
                    </button>
                  </form>
                ))}
              </div>
              {/* Reflect the derived funnel stage (§B): a real application shows
                  as filed even before an explicit trackStatus is materialized. */}
              <FunnelBar
                jobId={job.id}
                current={funnelStage({ status: job.status, trackStatus: job.trackStatus })}
              />
            </div>
          </div>

          {/* Meta strip */}
          <div
            className="mt-7 grid grid-cols-2 gap-x-6 gap-y-5 border-y py-5 sm:grid-cols-4 lg:grid-cols-6"
            style={{ borderColor: "rgba(231,226,216,0.08)" }}
          >
            <Meta label="Workplace">{job.workplaceType}</Meta>
            <Meta label="Eligibility">{job.locationEligibility.replace(/_/g, " ")}</Meta>
            <Meta label="Comp">
              {fmtComp(job.compMin, job.compMax, job.compCurrency) ?? "—"}
            </Meta>
            <Meta label="Source">{job.source}</Meta>
            <Meta label="First seen">{timeAgo(job.firstSeenAt)} ago</Meta>
            <Meta label="Route / status">
              <span className="flex flex-wrap gap-1.5">
                {job.route && (
                  <Pill tone={job.route === "instant" ? "signal" : "neutral"}>{job.route}</Pill>
                )}
                <Pill tone="neutral">{job.status}</Pill>
              </span>
            </Meta>
          </div>

          {/* Enrichment rationale */}
          <div className="mt-7">
            <SectionHeader
              label="Enrichment rationale"
              right={
                enrichment?.model ? <span className="tlm">{enrichment.model}</span> : undefined
              }
            />
            <div className="mt-4">
              {enrichment?.rationale ? (
                <p className="max-w-[760px] text-[14.5px] leading-[1.64] text-text-2">
                  {enrichment.rationale}
                </p>
              ) : (
                <p className="text-sm text-mid">
                  {enrichment
                    ? `Unscored — ${
                        Object.keys(enrichment.flags)
                          .filter((f) => f.includes("cap") || f.includes("failed"))
                          .join(", ") || "no rationale"
                      }.`
                    : `Not enriched — ${job.filterOutcome === "passed" ? "pending or cap-deferred" : `filtered: ${job.filterOutcome?.replace(/_/g, " ") ?? "unprocessed"}`}.`}
                </p>
              )}
            </div>
          </div>

          {/* Cover letter — provenance-aware (§2.F) */}
          {workspaceAttached ? (
            <div className="mt-8">
              <SectionHeader
                label="Cover letter · draft attached"
                right={
                  <Link
                    href={`/jobs/${job.id}/letter`}
                    className="font-mono text-[9.5px] uppercase tracking-[0.18em] text-mid transition-colors hover:text-bone"
                  >
                    open letter →
                  </Link>
                }
              />
              <div className="mt-4 flex flex-wrap items-center gap-3">
                <Pill tone="signal">WORKSPACE</Pill>
                <span className="tlm">
                  {workspaceModel ? `${modelLabel(workspaceModel)} · ` : ""}
                  {workspaceAttached.approvedAt
                    ? `approved ${timeAgo(workspaceAttached.approvedAt)} ago`
                    : "attached"}
                </span>
                <CopyButton targetId="attached-letter" label="Copy" />
                <Link
                  href={`/letters?job=${job.id}`}
                  className="font-mono text-[9.5px] uppercase tracking-[0.18em] text-mid transition-colors hover:text-bone"
                >
                  Re-open in workspace →
                </Link>
              </div>
              {letterPreview && (
                <p className="mt-3 max-w-[760px] truncate font-serif text-[15px] italic text-mid">
                  &ldquo;{letterPreview}&rdquo;
                </p>
              )}
              <textarea
                id="attached-letter"
                readOnly
                hidden
                defaultValue={workspaceAttached.content}
              />
            </div>
          ) : (
            <div className="mt-8">
              <SectionHeader label="Cover letter" />
              <div className="mt-4 flex flex-wrap items-center gap-3">
                <span className="text-sm text-mid">No letter yet.</span>
                <Link
                  href={`/letters?job=${job.id}`}
                  className="font-mono text-[9.5px] uppercase tracking-[0.18em] text-mid transition-colors hover:text-bone"
                >
                  Draft in workspace →
                </Link>
              </div>
            </div>
          )}

          {/* Flags */}
          {enrichment && Object.keys(enrichment.flags).length > 0 && (
            <div className="mt-8">
              <SectionHeader label="Flags" />
              <div className="mt-3.5 flex flex-wrap gap-2">
                {Object.keys(enrichment.flags).map((flag) => (
                  <Pill key={flag} tone="warn">
                    {flag.replace(/_/g, " ")}
                  </Pill>
                ))}
              </div>
            </div>
          )}

          <Rule className="my-7" inset={false} />

          {/* Provenance + locations */}
          <div className="grid gap-7 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
            <div>
              <SectionHeader label="Normalization" />
              <div className="mt-4 grid grid-cols-2 gap-5">
                <Telemetry label="Method" value={job.normalizationMethod ?? "—"} />
                <Telemetry
                  label="Confidence"
                  value={
                    job.normalizationConfidence != null
                      ? job.normalizationConfidence.toFixed(2)
                      : "—"
                  }
                />
                <Telemetry
                  label="Rule"
                  value={<span className="break-all">{job.normalizationRule ?? "—"}</span>}
                />
                <Telemetry
                  label="Filter"
                  value={job.filterOutcome?.replace(/_/g, " ") ?? "—"}
                />
              </div>
            </div>
            <div>
              <SectionHeader label="Locations" />
              <p className="mt-4 font-mono text-xs leading-relaxed text-mid">
                {job.locations.length ? job.locations.join("  ·  ") : "—"}
              </p>
              {job.filterFlags.length > 0 && (
                <div className="mt-4 flex flex-wrap gap-2">
                  {job.filterFlags.map((flag) => (
                    <Pill key={flag} tone="warn">
                      {flag.replace(/_/g, " ")}
                    </Pill>
                  ))}
                </div>
              )}
            </div>
          </div>

          <Rule className="my-7" inset={false} />

          {/* Description */}
          <SectionHeader label="Description" />
          <SafeMarkdown
            source={description}
            className="mt-4 max-h-[28rem] max-w-[820px] overflow-y-auto text-sm leading-relaxed text-mid"
          />

          <details className="mt-6">
            <summary className="tlm cursor-pointer list-none select-none hover:text-mid">
              Raw payload ▸
            </summary>
            <pre className="mt-3 max-h-96 overflow-auto rounded-[4px] bg-black/50 p-3 font-mono text-[0.6875rem] leading-relaxed text-mid">
              {JSON.stringify(job.raw, null, 2)}
            </pre>
          </details>
        </div>
      </section>
    </DashboardShell>
  );
}

/**
 * Funnel-stage control — files this pipeline job into the Intercepts "Funnel"
 * board (or removes it). Writes ONLY the inert `jobs.track_status` column via a
 * dedicated action; it never touches the pipeline lifecycle `status` above.
 * Clicking the active stage again untracks it (status "none").
 */
function FunnelBar({ jobId, current }: { jobId: string; current: string | null }) {
  return (
    <div className="mt-1.5 flex flex-col items-end gap-1.5">
      <span className="font-mono text-[8px] uppercase tracking-[0.18em] text-dim">Funnel</span>
      <div className="flex flex-wrap justify-end gap-1.5">
        {FUNNEL_STAGES.map((s) => {
          const on = current === s.key;
          return (
            <form key={s.key} action={setJobTrackStatusFromDetail}>
              <input type="hidden" name="jobId" value={jobId} />
              <input type="hidden" name="status" value={on ? "none" : s.key} />
              <button
                type="submit"
                title={on ? "Remove from funnel" : `File as ${s.label}`}
                className={cx(
                  "cursor-pointer rounded-[3px] px-2.5 py-1.5 font-mono text-[9px] uppercase tracking-[0.16em] transition-colors",
                  on
                    ? "text-bone [border:1px_solid_rgba(231,226,216,0.32)]"
                    : "text-muted [border:1px_solid_rgba(231,226,216,0.14)] hover:text-body",
                )}
              >
                {on ? `✓ ${s.label}` : s.label}
              </button>
            </form>
          );
        })}
      </div>
    </div>
  );
}

function Meta({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="font-mono text-[8px] uppercase tracking-[0.18em] text-dim">{label}</span>
      <span className="text-[12.5px] text-body">{children}</span>
    </div>
  );
}
