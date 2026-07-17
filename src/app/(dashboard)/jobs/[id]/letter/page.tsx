import Link from "next/link";
import { notFound } from "next/navigation";
import { desc, eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { companies, enrichments, jobs, letterConversations, letterDrafts, operatorFiles } from "@/db/schema";
import { getPollHealth } from "@/core/pipeline";
import { modelLabel } from "@/core/letter-workspace";
import { DashboardShell } from "@/components/shell/DashboardShell";
import { Button, Panel, Pill, ScoreBadge } from "@/components/ui";
import { CopyButton } from "@/components/ui/CopyButton";
import { timeAgo } from "@/lib/format";
import { saveDraft } from "../../../actions";
import { SteeringFacts } from "../SteeringFacts";

export const metadata = { title: "Peregrine — Letter draft" };
export const dynamic = "force-dynamic";

/**
 * The attached-letter surface (V5 §2.F) — the neutral viewer for the workspace
 * draft that occupies the per-job `letter_drafts` slot. Authoring happens in the
 * Letter Workspace; this page views the attached draft, allows inline edits, and
 * links back to the workspace to re-author. The Slack alert deep-links here.
 */

export default async function LetterPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ saved?: string; error?: string }>;
}) {
  const { id } = await params;
  const notice = await searchParams;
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

  const [resume] = await db
    .select({ filename: operatorFiles.filename })
    .from(operatorFiles)
    .where(eq(operatorFiles.kind, "resume"))
    .limit(1);

  // The slot itself is the source of truth for "the attached letter" (§3.4).
  const [draft] = await db
    .select()
    .from(letterDrafts)
    .where(eq(letterDrafts.jobId, job.id))
    .limit(1);

  let workspaceModel: string | null = null;
  if (draft?.conversationId) {
    const [conversation] = await db
      .select({ model: letterConversations.model })
      .from(letterConversations)
      .where(eq(letterConversations.id, draft.conversationId))
      .limit(1);
    workspaceModel = conversation?.model ?? null;
  }

  return (
    <DashboardShell
      active="intercepts"
      title="Letter draft"
      count={company?.name}
      pollAgeMinutes={poll.lastPollAgeMinutes}
    >
      <SteeringFacts
        snapshot={{
          "job.id": job.id,
          "job.title": job.title,
          "job.company": company?.name ?? null,
          "job.score": enrichment?.score ?? null,
          "job.status": job.status,
          "job.track_status": job.trackStatus,
          "job.route": job.route,
          "job.apply_url_present": Boolean(job.applyUrl),
        }}
      />
      <div className="mb-4 flex items-center justify-between">
        <Link href={`/jobs/${job.id}`} className="tlm transition-colors hover:text-ink-dim">
          ← Job detail
        </Link>
        <span className="flex items-center gap-2">
          {notice.saved && <Pill tone="ok">draft saved</Pill>}
          {notice.error && <Pill tone="fail">{notice.error}</Pill>}
        </span>
      </div>

      {!draft ? (
        <Panel hud label="No letter yet">
          <p className="text-sm text-ink-dim">
            No letter is attached to this target yet
            {enrichment ? "" : " (not enriched)"}. Author one in the workspace — it will travel
            with the target everywhere.
          </p>
          <div className="mt-4">
            <Button href={`/letters?job=${job.id}`} variant="primary">
              Draft in workspace →
            </Button>
          </div>
        </Panel>
      ) : (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
          {/* Draft editor */}
          <Panel
            hud
            label="Draft · workspace"
            aside={
              <span className="flex items-center gap-2">
                <Pill tone="signal">WORKSPACE</Pill>
                <span className="tlm">
                  {workspaceModel ? `${modelLabel(workspaceModel)} · ` : ""}
                  {draft.approvedAt
                    ? `approved ${timeAgo(draft.approvedAt)} ago`
                    : `updated ${timeAgo(draft.updatedAt)} ago`}
                </span>
              </span>
            }
          >
            <form action={saveDraft} className="flex flex-col gap-3">
              <input type="hidden" name="jobId" value={job.id} />
              <textarea
                id="letter-content"
                name="content"
                rows={26}
                defaultValue={draft.content}
                className="w-full resize-y rounded-sm border border-hairline-2 bg-obsidian/40 p-4 text-sm leading-relaxed text-ink outline-none focus:border-signal/50"
              />
              <div className="flex flex-wrap items-center gap-2">
                <Button type="submit" variant="ghost">
                  Save edits
                </Button>
                <CopyButton targetId="letter-content" />
                <Button href={`/letters?job=${job.id}`} variant="ghost">
                  Open in workspace ↗
                </Button>
                {job.applyUrl ? (
                  <Button
                    href={job.applyUrl}
                    variant="primary"
                    target="_blank"
                    rel="noreferrer"
                  >
                    Open application ↗
                  </Button>
                ) : (
                  <Button variant="primary" disabled title="No application URL is available">
                    Application unavailable
                  </Button>
                )}
                {resume && (
                  <Button href="/api/files/resume" variant="ghost" title={resume.filename}>
                    Resume ↓
                  </Button>
                )}
              </div>
            </form>
          </Panel>

          {/* Context rail */}
          <div className="flex flex-col gap-6 lg:sticky lg:top-6 lg:self-start">
            <Panel
              label="Target"
              aside={<ScoreBadge score={enrichment?.score ?? null} size="sm" />}
            >
              <h3 className="font-[family-name:var(--font-display)] text-base font-medium leading-snug text-ink">
                {job.title}
              </h3>
              <p className="mt-0.5 text-sm text-ink-dim">{company?.name}</p>
              {enrichment?.rationale && (
                <>
                  <hr className="horizon my-4" />
                  <p className="tlm mb-2">Why it scored</p>
                  <p className="text-xs leading-relaxed text-ink-dim">{enrichment.rationale}</p>
                </>
              )}
            </Panel>

            <Panel label="Authored in the workspace">
              <p className="text-sm leading-relaxed text-ink-dim">
                This letter was written in the Letter Workspace from your uploaded materials.
                Re-open it to revise in chat, or edit inline here.
              </p>
              <p className="mt-3 font-mono text-[0.625rem] text-ink-faint">
                provenance · workspace{workspaceModel ? ` · ${modelLabel(workspaceModel)}` : ""}
              </p>
            </Panel>
          </div>
        </div>
      )}
    </DashboardShell>
  );
}
