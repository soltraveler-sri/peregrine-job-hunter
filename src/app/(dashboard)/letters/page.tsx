import Link from "next/link";
import { redirect } from "next/navigation";
import { desc, eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { companies, enrichments, jobs, letterDrafts } from "@/db/schema";
import { getPollHealth } from "@/core/pipeline";
import { getLetterInstructions } from "@/core/settings";
import { extractLetter } from "@/core/letter-context";
import {
  DEFAULT_WORKSPACE_MODEL,
  LETTER_WORKSPACE_MODELS,
  createOrOpenConversation,
  getConversation,
  listConversations,
  listLibraryDocuments,
  listMessages,
  getVirtualResume,
} from "@/core/letter-workspace";
import { listOpportunities } from "@/steerable/queries/jobs";
import { DashboardShell } from "@/components/shell/DashboardShell";
import { Panel, cx } from "@/components/ui";
import { timeAgo } from "@/lib/format";
import { ContextLibrary } from "./ContextLibrary";
import { ConnectJob, type Opportunity } from "./ConnectJob";
import { Conversation, type UiMessage } from "./Conversation";
import { SteeringFacts } from "./SteeringFacts";

export const metadata = { title: "Peregrine — Letters" };
export const dynamic = "force-dynamic";

/**
 * Letter Workspace (V5 §2) — the generative, conversational cover-letter
 * authoring home. A global context library (collapsed) over either an empty
 * "connect a job" state or the connected two-column conversation surface. Bone
 * is spent once, on Approve & attach, inside the conversation.
 */

export default async function LettersPage({
  searchParams,
}: {
  searchParams: Promise<{
    c?: string;
    job?: string;
    libSaved?: string;
    libError?: string;
    libDeleted?: string;
    attached?: string;
    draftSaved?: string;
    error?: string;
  }>;
}) {
  const params = await searchParams;
  const db = getDb();

  // Job-side deep link (§2.F): /letters?job=<id> opens (idempotently) that
  // job's conversation and lands on a stable ?c= URL.
  if (params.job && !params.c) {
    const { id } = await createOrOpenConversation(params.job);
    redirect(`/letters?c=${id}`);
  }

  const poll = await getPollHealth();
  const [documents, virtualResume, instructions, recents, opportunities] = await Promise.all([
    listLibraryDocuments(),
    getVirtualResume(),
    getLetterInstructions(),
    listConversations(8),
    listOpportunities({ limit: 50 }),
  ]);

  const countByKind = {
    resume: virtualResume ? 1 : 0,
    cover_letter_example: 0,
    portfolio: 0,
    style_guide: 0,
    other: 0,
  };
  for (const doc of documents) countByKind[doc.kind] += 1;

  // Resolve the open conversation, if any.
  const conversation = params.c ? await getConversation(params.c) : null;
  const active = conversation && conversation.status === "active" ? conversation : null;

  let conversationView: Awaited<ReturnType<typeof buildConversationView>> | null = null;
  if (active) {
    conversationView = await buildConversationView(db, active);
  }

  const opportunityList: Opportunity[] = opportunities.map((job) => ({
    id: job.id,
    title: job.title,
    company: job.company,
    score: job.score,
    status: job.status,
    route: job.route,
  }));

  return (
    <DashboardShell
      active="letters"
      title="Letters"
      sub="LETTER WORKSPACE"
      pollAgeMinutes={poll.lastPollAgeMinutes}
    >
      <SteeringFacts
        snapshot={{
          "documents.count_by_kind": countByKind,
          "instructions.present": instructions.markdown.trim().length > 0,
          "connected_job.id": conversationView?.jobId ?? null,
          "conversation.model": conversationView?.model ?? null,
          "draft.attached": conversationView?.draftAttached ?? false,
        }}
      />

      <div className="flex flex-col gap-5">
        {params.attached && <Notice tone="ok">Attached to {params.attached} — it now travels with the target.</Notice>}
        {params.draftSaved && <Notice tone="ok">draft saved</Notice>}
        {params.libSaved && <Notice tone="ok">saved {params.libSaved}</Notice>}
        {params.libDeleted && <Notice tone="ok">document removed from the library</Notice>}
        {params.libError && <Notice tone="fail">{params.libError}</Notice>}
        {params.error && <Notice tone="fail">{params.error}</Notice>}

        <ContextLibrary
          documents={documents}
          virtualResume={virtualResume}
          instructions={instructions.markdown}
          defaultOpen={Boolean(params.libError)}
        />

        {conversationView ? (
          <Conversation
            conversationId={conversationView.id}
            jobId={conversationView.jobId}
            jobTitle={conversationView.jobTitle}
            companyName={conversationView.companyName}
            score={conversationView.score}
            workplaceLabel={conversationView.workplaceLabel}
            model={conversationView.model}
            models={LETTER_WORKSPACE_MODELS}
            initialMessages={conversationView.messages}
            initialDraft={conversationView.draft}
            draftAttached={conversationView.draftAttached}
            hasAssembledDraft={conversationView.hasAssembledDraft}
            approvedAgoLabel={conversationView.approvedAgoLabel}
          />
        ) : (
          <EmptyState opportunities={opportunityList} recents={recents} />
        )}
      </div>
    </DashboardShell>
  );
}

async function buildConversationView(
  db: ReturnType<typeof getDb>,
  conversation: NonNullable<Awaited<ReturnType<typeof getConversation>>>,
) {
  const [job] = await db
    .select({
      id: jobs.id,
      title: jobs.title,
      workplaceType: jobs.workplaceType,
      route: jobs.route,
      companyName: companies.name,
    })
    .from(jobs)
    .innerJoin(companies, eq(companies.id, jobs.companyId))
    .where(eq(jobs.id, conversation.jobId))
    .limit(1);

  const [enrichment] = await db
    .select({ score: enrichments.score })
    .from(enrichments)
    .where(eq(enrichments.jobId, conversation.jobId))
    .orderBy(desc(enrichments.createdAt))
    .limit(1);

  const [draftRow] = await db
    .select({
      source: letterDrafts.source,
      conversationId: letterDrafts.conversationId,
      approvedAt: letterDrafts.approvedAt,
    })
    .from(letterDrafts)
    .where(eq(letterDrafts.jobId, conversation.jobId))
    .limit(1);

  const rawMessages = await listMessages(conversation.id);
  const messages: UiMessage[] = rawMessages.map((message) => {
    if (message.role === "user") {
      return {
        id: message.id,
        role: "user",
        body: message.content,
        producedDraft: false,
        source: message.source,
      };
    }
    const { letter, commentary } = extractLetter(message.content);
    const producedDraft = letter !== null;
    return {
      id: message.id,
      role: "assistant",
      body: commentary || (producedDraft ? "Drafted." : message.content),
      producedDraft,
      draftText: producedDraft ? undefined : message.content,
      source: message.source,
    };
  });

  const draftAttached =
    draftRow?.source === "workspace" && draftRow.conversationId === conversation.id;

  return {
    id: conversation.id,
    jobId: conversation.jobId,
    jobTitle: job?.title ?? "(unknown)",
    companyName: job?.companyName ?? "(unknown)",
    score: enrichment?.score ?? null,
    workplaceLabel: [job?.workplaceType, job?.route].filter(Boolean).join(" · ") || null,
    model: conversation.model || DEFAULT_WORKSPACE_MODEL,
    messages,
    draft: conversation.currentDraft ?? "",
    draftAttached,
    hasAssembledDraft: draftRow?.source === "assembled",
    approvedAgoLabel: draftRow?.approvedAt ? `${timeAgo(draftRow.approvedAt)} ago` : null,
  };
}

function EmptyState({
  opportunities,
  recents,
}: {
  opportunities: Opportunity[];
  recents: Awaited<ReturnType<typeof listConversations>>;
}) {
  return (
    <Panel>
      <div className="flex min-h-[280px] flex-col items-center justify-center gap-5 px-6 py-10 text-center">
        <p className="font-serif text-[22px] leading-snug text-platinum">
          ◇ No job connected yet.
        </p>
        <p className="max-w-[24rem] text-sm leading-relaxed text-mid">
          Connect a target from your pipeline to begin drafting an original cover letter from
          your uploaded materials.
        </p>
        <ConnectJob opportunities={opportunities} />
        {recents.length > 0 && (
          <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
            <span className="tlm">recent:</span>
            {recents.map((recent) => (
              <Link
                key={recent.id}
                href={`/letters?c=${recent.id}`}
                className="rounded-[3px] px-2.5 py-1 font-mono text-[10px] text-mid transition-colors hover:text-body"
                style={{ background: "rgba(231,226,216,0.05)" }}
              >
                {recent.companyName} · {recent.jobTitle}
                {recent.draftAttached ? " ✓" : ""}
              </Link>
            ))}
          </div>
        )}
      </div>
    </Panel>
  );
}

function Notice({ tone, children }: { tone: "ok" | "fail"; children: React.ReactNode }) {
  return (
    <p
      className={cx(
        "rounded-[4px] px-3 py-2 font-mono text-xs",
        tone === "fail" ? "text-bone" : "text-mid",
      )}
      style={{
        border:
          tone === "fail"
            ? "1px solid rgba(231,226,216,0.3)"
            : "1px solid rgba(231,226,216,0.14)",
      }}
    >
      {children}
    </p>
  );
}
