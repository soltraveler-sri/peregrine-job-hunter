import { and, desc, eq, sql } from "drizzle-orm";
import { getDb, type Db } from "@/db/client";
import {
  companies,
  jobs,
  letterConversations,
  letterDocuments,
  letterDrafts,
  letterMessages,
  operatorFiles,
  type LetterConversationRecord,
  type LetterDocumentRecord,
  type LetterMessageRecord,
} from "@/db/schema";
import { fmtComp, stripHtml } from "@/lib/format";
import { getLetterInstructions, getOperatorProfile } from "@/core/settings";
import { parseUpload } from "@/core/letter-docs";
import {
  assembleContext,
  type AssembledContext,
  type ContextDocument,
} from "@/core/letter-context";
import { planWorkspaceApprove } from "@/core/letter-approve";

/**
 * Letter Workspace data access (V5 §3–4). One conversation per job is the
 * elegant core: web opens it by `jobId`, Slack (Phase 2) by
 * `(slackChannelId, slackThreadTs)`, both appending to the same messages.
 */

export interface WorkspaceModel {
  id: string;
  label: string;
}

/** Full model ids stored in `letter_conversations.model` (closure #2). */
export const LETTER_WORKSPACE_MODELS: WorkspaceModel[] = [
  { id: "claude-sonnet-5", label: "Sonnet 5" },
  { id: "gpt-5.6-terra", label: "GPT-5.6 Terra" },
];
export const DEFAULT_WORKSPACE_MODEL = LETTER_WORKSPACE_MODELS[0].id;

/** Agentic chat runs at medium effort (LLM-call policy: agentic = effort ≥ medium). */
export const WORKSPACE_CHAT_EFFORT = "medium" as const;
/** Generous ceiling — a full letter plus commentary, loud on truncation. */
export const WORKSPACE_MAX_OUTPUT_TOKENS = 4096;

export function isValidWorkspaceModel(id: string): boolean {
  return LETTER_WORKSPACE_MODELS.some((model) => model.id === id);
}

export function modelLabel(id: string): string {
  return LETTER_WORKSPACE_MODELS.find((model) => model.id === id)?.label ?? id;
}

// ---------------------------------------------------------------------------
// Context library
// ---------------------------------------------------------------------------

export type LibraryDocument = Omit<LetterDocumentRecord, "originalBase64" | "extractedText"> & {
  hasOriginal: boolean;
};

export async function listLibraryDocuments(db: Db = getDb()): Promise<LibraryDocument[]> {
  const rows = await db
    .select({
      id: letterDocuments.id,
      kind: letterDocuments.kind,
      name: letterDocuments.name,
      mimeType: letterDocuments.mimeType,
      sizeBytes: letterDocuments.sizeBytes,
      tokenEstimate: letterDocuments.tokenEstimate,
      hasOriginal: sql<boolean>`${letterDocuments.originalBase64} is not null`,
      createdAt: letterDocuments.createdAt,
      updatedAt: letterDocuments.updatedAt,
    })
    .from(letterDocuments)
    .orderBy(desc(letterDocuments.updatedAt));
  return rows;
}

/**
 * The operator's existing resume, surfaced read-only as a virtual library row
 * (closure #4) — no byte migration. Null when none uploaded.
 */
export async function getVirtualResume(
  db: Db = getDb(),
): Promise<{ filename: string; sizeBytes: number; updatedAt: Date } | null> {
  const [row] = await db
    .select({
      filename: operatorFiles.filename,
      sizeBytes: operatorFiles.sizeBytes,
      updatedAt: operatorFiles.updatedAt,
    })
    .from(operatorFiles)
    .where(eq(operatorFiles.kind, "resume"))
    .limit(1);
  return row ?? null;
}

export interface CreateDocumentInput {
  kind: LetterDocumentRecord["kind"];
  name: string;
  mimeType: string;
  sizeBytes: number;
  extractedText: string;
  tokenEstimate: number;
  originalBase64: string | null;
}

export async function createDocument(
  input: CreateDocumentInput,
  db: Db = getDb(),
): Promise<LetterDocumentRecord> {
  const [row] = await db.insert(letterDocuments).values(input).returning();
  return row;
}

export async function deleteDocument(id: string, db: Db = getDb()): Promise<boolean> {
  const deleted = await db
    .delete(letterDocuments)
    .where(eq(letterDocuments.id, id))
    .returning({ id: letterDocuments.id });
  return deleted.length > 0;
}

// ---------------------------------------------------------------------------
// Conversation lifecycle
// ---------------------------------------------------------------------------

/** Idempotent on jobId (§3.2) — one conversation per job. */
export async function createOrOpenConversation(
  jobId: string,
  db: Db = getDb(),
): Promise<{ id: string; created: boolean }> {
  const [existing] = await db
    .select({ id: letterConversations.id })
    .from(letterConversations)
    .where(eq(letterConversations.jobId, jobId))
    .limit(1);
  if (existing) {
    // Re-opening a previously disconnected conversation reactivates it.
    await db
      .update(letterConversations)
      .set({ status: "active" })
      .where(eq(letterConversations.id, existing.id));
    return { id: existing.id, created: false };
  }
  const [created] = await db
    .insert(letterConversations)
    .values({ jobId })
    .onConflictDoNothing({ target: letterConversations.jobId })
    .returning({ id: letterConversations.id });
  if (created) return { id: created.id, created: true };
  // Concurrent first open — read the winner's row.
  const [row] = await db
    .select({ id: letterConversations.id })
    .from(letterConversations)
    .where(eq(letterConversations.jobId, jobId))
    .limit(1);
  return { id: row.id, created: false };
}

export async function getConversation(
  id: string,
  db: Db = getDb(),
): Promise<LetterConversationRecord | null> {
  const [row] = await db
    .select()
    .from(letterConversations)
    .where(eq(letterConversations.id, id))
    .limit(1);
  return row ?? null;
}

export async function getConversationByJob(
  jobId: string,
  db: Db = getDb(),
): Promise<LetterConversationRecord | null> {
  const [row] = await db
    .select()
    .from(letterConversations)
    .where(eq(letterConversations.jobId, jobId))
    .limit(1);
  return row ?? null;
}

/**
 * Look up the conversation a Slack thread is bound to (V5 §3.2, §5.4). Slack
 * carries no jobId on a thread reply — only `(channel, thread_ts)` — so this is
 * the Slack-side window onto the same one-per-job conversation the web opens by
 * jobId. Both append to the same `letter_messages`.
 */
export async function getConversationBySlackThread(
  slackChannelId: string,
  slackThreadTs: string,
  db: Db = getDb(),
): Promise<LetterConversationRecord | null> {
  const [row] = await db
    .select()
    .from(letterConversations)
    .where(
      and(
        eq(letterConversations.slackChannelId, slackChannelId),
        eq(letterConversations.slackThreadTs, slackThreadTs),
      ),
    )
    .limit(1);
  return row ?? null;
}

/**
 * Bind a conversation to the Slack alert thread it will be authored in (V5
 * §5.4 step 2). Idempotent: re-binding the same thread is a no-op, and the
 * unique `(slackChannelId, slackThreadTs)` index guards against two
 * conversations claiming one thread.
 */
export async function bindSlackThread(
  conversationId: string,
  slackChannelId: string,
  slackThreadTs: string,
  db: Db = getDb(),
): Promise<void> {
  await db
    .update(letterConversations)
    .set({ slackChannelId, slackThreadTs })
    .where(eq(letterConversations.id, conversationId));
}

/**
 * Light job title + company for a conversation (Slack intro text, file names,
 * approve confirmation) — no context assembly, no resume parse. Null when the
 * conversation or its job is missing.
 */
export async function getConversationJobMeta(
  conversationId: string,
  db: Db = getDb(),
): Promise<{ jobId: string; jobTitle: string; companyName: string } | null> {
  const [row] = await db
    .select({
      jobId: letterConversations.jobId,
      jobTitle: jobs.title,
      companyName: companies.name,
    })
    .from(letterConversations)
    .innerJoin(jobs, eq(jobs.id, letterConversations.jobId))
    .innerJoin(companies, eq(companies.id, jobs.companyId))
    .where(eq(letterConversations.id, conversationId))
    .limit(1);
  return row ?? null;
}

export interface ConversationSummary {
  id: string;
  jobId: string;
  jobTitle: string;
  companyName: string;
  model: string;
  draftAttached: boolean;
  hasDraft: boolean;
  lastMessageAt: Date;
}

/** Recent active conversations for the empty-state "recent:" chips (§2.A). */
export async function listConversations(
  limit = 8,
  db: Db = getDb(),
): Promise<ConversationSummary[]> {
  const rows = await db
    .select({
      id: letterConversations.id,
      jobId: letterConversations.jobId,
      jobTitle: jobs.title,
      companyName: companies.name,
      model: letterConversations.model,
      currentDraft: letterConversations.currentDraft,
      lastMessageAt: letterConversations.lastMessageAt,
      draftSource: letterDrafts.source,
      draftConversationId: letterDrafts.conversationId,
    })
    .from(letterConversations)
    .innerJoin(jobs, eq(jobs.id, letterConversations.jobId))
    .innerJoin(companies, eq(companies.id, jobs.companyId))
    .leftJoin(letterDrafts, eq(letterDrafts.jobId, letterConversations.jobId))
    .where(eq(letterConversations.status, "active"))
    .orderBy(desc(letterConversations.lastMessageAt))
    .limit(limit);
  return rows.map((row) => ({
    id: row.id,
    jobId: row.jobId,
    jobTitle: row.jobTitle,
    companyName: row.companyName,
    model: row.model,
    hasDraft: Boolean(row.currentDraft),
    draftAttached:
      row.draftSource === "workspace" && row.draftConversationId === row.id,
    lastMessageAt: row.lastMessageAt,
  }));
}

export async function setConversationModel(
  id: string,
  model: string,
  db: Db = getDb(),
): Promise<boolean> {
  if (!isValidWorkspaceModel(model)) return false;
  const updated = await db
    .update(letterConversations)
    .set({ model })
    .where(eq(letterConversations.id, id))
    .returning({ id: letterConversations.id });
  return updated.length > 0;
}

export async function disconnectConversation(id: string, db: Db = getDb()): Promise<boolean> {
  const updated = await db
    .update(letterConversations)
    .set({ status: "archived" })
    .where(eq(letterConversations.id, id))
    .returning({ id: letterConversations.id });
  return updated.length > 0;
}

/** Hand-edit the working draft (no model call). */
export async function saveDraftEdit(
  id: string,
  content: string,
  db: Db = getDb(),
): Promise<boolean> {
  const updated = await db
    .update(letterConversations)
    .set({ currentDraft: content })
    .where(eq(letterConversations.id, id))
    .returning({ id: letterConversations.id });
  return updated.length > 0;
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export async function listMessages(
  conversationId: string,
  db: Db = getDb(),
): Promise<LetterMessageRecord[]> {
  return db
    .select()
    .from(letterMessages)
    .where(eq(letterMessages.conversationId, conversationId))
    .orderBy(letterMessages.createdAt);
}

export interface AppendMessageInput {
  conversationId: string;
  role: "user" | "assistant";
  source?: "web" | "slack";
  content: string;
  producedDraft?: boolean;
  model?: string | null;
  tokensIn?: number | null;
  tokensOut?: number | null;
}

export async function appendMessage(
  input: AppendMessageInput,
  db: Db = getDb(),
): Promise<LetterMessageRecord> {
  const [row] = await db
    .insert(letterMessages)
    .values({
      conversationId: input.conversationId,
      role: input.role,
      source: input.source ?? "web",
      content: input.content,
      producedDraft: input.producedDraft ?? false,
      model: input.model ?? null,
      tokensIn: input.tokensIn ?? null,
      tokensOut: input.tokensOut ?? null,
    })
    .returning();
  await db
    .update(letterConversations)
    .set({ lastMessageAt: new Date() })
    .where(eq(letterConversations.id, input.conversationId));
  return row;
}

/** Point `current_draft` at the letter a just-persisted assistant turn produced. */
export async function updateCurrentDraft(
  conversationId: string,
  draft: string,
  messageId: string,
  db: Db = getDb(),
): Promise<void> {
  await db
    .update(letterConversations)
    .set({ currentDraft: draft, currentDraftMessageId: messageId })
    .where(eq(letterConversations.id, conversationId));
}

// ---------------------------------------------------------------------------
// Approve & attach (§2.E, §3.4) — the two-authors-one-slot reconciliation.
// ---------------------------------------------------------------------------

export class NoDraftToApproveError extends Error {
  constructor() {
    super("There is no working draft to approve yet.");
    this.name = "NoDraftToApproveError";
  }
}

export interface ApproveResult {
  jobId: string;
  jobTitle: string;
  companyName: string;
  /** True when this overwrote an existing block-assembled draft (§2.E). */
  replacedAssembled: boolean;
}

/**
 * Upsert the conversation's `current_draft` into the per-job `letter_drafts`
 * slot with workspace provenance (§3.4). Last-write-wins, but the returned
 * `replacedAssembled` lets the UI name an honest overwrite — never a silent
 * clobber.
 */
export async function approveDraft(
  conversationId: string,
  db: Db = getDb(),
): Promise<ApproveResult> {
  const conversation = await getConversation(conversationId, db);
  if (!conversation) throw new Error("conversation not found");
  const draft = conversation.currentDraft?.trim();
  if (!draft) throw new NoDraftToApproveError();

  const [meta] = await db
    .select({ jobTitle: jobs.title, companyName: companies.name })
    .from(jobs)
    .innerJoin(companies, eq(companies.id, jobs.companyId))
    .where(eq(jobs.id, conversation.jobId))
    .limit(1);

  const [existing] = await db
    .select({ source: letterDrafts.source })
    .from(letterDrafts)
    .where(eq(letterDrafts.jobId, conversation.jobId))
    .limit(1);

  const now = new Date();
  const plan = planWorkspaceApprove({
    content: draft,
    conversationId,
    priorSource: existing?.source,
    now,
  });

  await db
    .insert(letterDrafts)
    .values({ jobId: conversation.jobId, ...plan.values })
    .onConflictDoUpdate({
      target: letterDrafts.jobId,
      set: { ...plan.values, updatedAt: now },
    });

  return {
    jobId: conversation.jobId,
    jobTitle: meta?.jobTitle ?? "(unknown)",
    companyName: meta?.companyName ?? "(unknown)",
    replacedAssembled: plan.replacedAssembled,
  };
}

// ---------------------------------------------------------------------------
// Context assembly loader (§4.3) — gathers the library + job into system blocks.
// ---------------------------------------------------------------------------

export interface LoadedContext extends AssembledContext {
  model: string;
  jobTitle: string;
  companyName: string;
}

/**
 * Build the per-turn system context for a conversation: instructions + library
 * (letter_documents, plus the operator's virtual resume parsed on demand) + the
 * connected job. Pure assembly/budgeting lives in `letter-context.ts`; this
 * function only does the DB/parse gathering.
 */
export async function loadConversationContext(
  conversationId: string,
  db: Db = getDb(),
): Promise<LoadedContext | null> {
  const conversation = await getConversation(conversationId, db);
  if (!conversation) return null;

  const [job] = await db
    .select({
      title: jobs.title,
      descriptionHtml: jobs.descriptionHtml,
      workplaceType: jobs.workplaceType,
      locationEligibility: jobs.locationEligibility,
      compMin: jobs.compMin,
      compMax: jobs.compMax,
      compCurrency: jobs.compCurrency,
      companyName: companies.name,
      companyTier: companies.tier,
      companyStage: companies.stage,
      companyTags: companies.industryTags,
    })
    .from(jobs)
    .innerJoin(companies, eq(companies.id, jobs.companyId))
    .where(eq(jobs.id, conversation.jobId))
    .limit(1);
  if (!job) return null;

  const [instructions, profile, docRows] = await Promise.all([
    getLetterInstructions(),
    getOperatorProfile(),
    db
      .select({
        kind: letterDocuments.kind,
        name: letterDocuments.name,
        extractedText: letterDocuments.extractedText,
      })
      .from(letterDocuments)
      .orderBy(desc(letterDocuments.updatedAt)),
  ]);

  const documents: ContextDocument[] = docRows.map((row) => ({
    kind: row.kind,
    name: row.name,
    extractedText: row.extractedText,
  }));

  // Surface the operator's existing resume into context by parsing its bytes on
  // demand (closure #4 — no byte migration into letter_documents).
  const [resumeFile] = await db
    .select({
      filename: operatorFiles.filename,
      mimeType: operatorFiles.mimeType,
      dataBase64: operatorFiles.dataBase64,
    })
    .from(operatorFiles)
    .where(eq(operatorFiles.kind, "resume"))
    .limit(1);
  if (resumeFile) {
    try {
      const parsed = await parseUpload({
        name: resumeFile.filename,
        mimeType: resumeFile.mimeType,
        bytes: Buffer.from(resumeFile.dataBase64, "base64"),
      });
      if (parsed.text.trim()) {
        documents.push({
          kind: "resume",
          name: `${resumeFile.filename} (operator resume)`,
          extractedText: parsed.text,
        });
      }
    } catch (error) {
      // Never let a resume parse failure break the chat — log and continue.
      console.warn(
        `loadConversationContext: operator resume parse failed (non-fatal): ${
          error instanceof Error ? error.message : error
        }`,
      );
    }
  }

  const assembled = assembleContext({
    instructions: instructions.markdown,
    operatorProfile: profile?.markdown ?? null,
    documents,
    job: {
      title: job.title,
      companyName: job.companyName,
      companyTier: job.companyTier,
      companyStage: job.companyStage,
      companyTags: job.companyTags,
      workplaceType: job.workplaceType,
      locationEligibility: job.locationEligibility.replace(/_/g, " "),
      compLabel: fmtComp(job.compMin, job.compMax, job.compCurrency),
      descriptionText: stripHtml(job.descriptionHtml),
    },
  });

  return {
    ...assembled,
    model: conversation.model,
    jobTitle: job.title,
    companyName: job.companyName,
  };
}
