"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireDashboardAuth } from "@/lib/dashboard-auth";
import { setLetterInstructions } from "@/core/settings";
import {
  ORIGINAL_RETAIN_MAX_BYTES,
  UPLOAD_MAX_BYTES,
  UnsupportedDocumentError,
  classifyUpload,
  parseUpload,
} from "@/core/letter-docs";
import { LETTER_DOC_KINDS } from "@/db/schema";
import {
  NoDraftToApproveError,
  approveDraft,
  createDocument,
  createOrOpenConversation,
  deleteDocument,
  disconnectConversation,
  isValidWorkspaceModel,
  saveDraftEdit,
  setConversationModel,
} from "@/core/letter-workspace";

/**
 * Letter Workspace mutations (V5 §4.1). Every action re-verifies the session
 * (defense-in-depth) and reports through redirect query params, mirroring the
 * dashboard's server-action idiom. Streaming chat is a route handler, not here.
 */

const DOC_KIND_SET = new Set<string>(LETTER_DOC_KINDS);

export async function uploadDocument(formData: FormData) {
  await requireDashboardAuth();
  const kind = String(formData.get("kind") ?? "");
  const file = formData.get("file");
  if (!DOC_KIND_SET.has(kind)) redirect("/letters?libError=pick+a+document+kind");
  if (!(file instanceof File) || file.size === 0) {
    redirect("/letters?libError=choose+a+file+first");
  }
  if (file.size > UPLOAD_MAX_BYTES) {
    redirect("/letters?libError=file+must+be+under+4MB");
  }
  if (!classifyUpload(file.name, file.type)) {
    redirect("/letters?libError=upload+a+pdf%2C+docx%2C+md%2C+or+txt");
  }

  const bytes = Buffer.from(await file.arrayBuffer());
  let parsed;
  try {
    parsed = await parseUpload({ name: file.name, mimeType: file.type, bytes });
  } catch (error) {
    const message =
      error instanceof UnsupportedDocumentError
        ? "unsupported file type"
        : "the file could not be parsed to text";
    redirect(`/letters?libError=${encodeURIComponent(message)}`);
  }
  if (!parsed.text.trim()) {
    redirect("/letters?libError=no+text+could+be+extracted+from+that+file");
  }

  await createDocument({
    kind: kind as (typeof LETTER_DOC_KINDS)[number],
    name: file.name,
    mimeType: file.type || "application/octet-stream",
    sizeBytes: file.size,
    extractedText: parsed.text,
    tokenEstimate: parsed.tokenEstimate,
    // Retain original bytes only under the size gate (§3.1).
    originalBase64:
      file.size <= ORIGINAL_RETAIN_MAX_BYTES ? bytes.toString("base64") : null,
  });
  revalidatePath("/letters");
  redirect(`/letters?libSaved=${encodeURIComponent(file.name)}`);
}

export async function deleteDocumentAction(formData: FormData) {
  await requireDashboardAuth();
  const id = String(formData.get("id") ?? "");
  if (!id) redirect("/letters?libError=missing+document+id");
  const deleted = await deleteDocument(id);
  if (!deleted) redirect("/letters?libError=document+not+found");
  revalidatePath("/letters");
  redirect("/letters?libDeleted=1");
}

export async function saveInstructions(formData: FormData) {
  await requireDashboardAuth();
  const markdown = String(formData.get("markdown") ?? "");
  await setLetterInstructions(markdown);
  revalidatePath("/letters");
  redirect("/letters?libSaved=instructions");
}

export async function connectJob(formData: FormData) {
  await requireDashboardAuth();
  const jobId = String(formData.get("jobId") ?? "");
  if (!jobId) redirect("/letters?error=missing+job+id");
  const { id } = await createOrOpenConversation(jobId);
  revalidatePath("/letters");
  redirect(`/letters?c=${id}`);
}

export async function setModel(formData: FormData) {
  await requireDashboardAuth();
  const conversationId = String(formData.get("conversationId") ?? "");
  const model = String(formData.get("model") ?? "");
  if (!conversationId || !isValidWorkspaceModel(model)) {
    redirect("/letters?error=invalid+model+selection");
  }
  await setConversationModel(conversationId, model);
  revalidatePath("/letters");
  redirect(`/letters?c=${conversationId}`);
}

export async function saveDraft(formData: FormData) {
  await requireDashboardAuth();
  const conversationId = String(formData.get("conversationId") ?? "");
  const content = String(formData.get("content") ?? "");
  if (!conversationId) redirect("/letters?error=missing+conversation+id");
  const ok = await saveDraftEdit(conversationId, content);
  if (!ok) redirect("/letters?error=conversation+not+found");
  revalidatePath("/letters");
  redirect(`/letters?c=${conversationId}&draftSaved=1`);
}

export async function approve(formData: FormData) {
  await requireDashboardAuth();
  const conversationId = String(formData.get("conversationId") ?? "");
  if (!conversationId) redirect("/letters?error=missing+conversation+id");
  // Persist the exact draft-panel text first so Approve attaches what the user
  // sees, even if they hand-edited after the last chat turn and never hit Save.
  const content = formData.get("content");
  if (typeof content === "string") await saveDraftEdit(conversationId, content);
  let result;
  try {
    result = await approveDraft(conversationId);
  } catch (error) {
    if (error instanceof NoDraftToApproveError) {
      redirect(`/letters?c=${conversationId}&error=no+draft+to+approve+yet`);
    }
    throw error;
  }
  revalidatePath("/letters");
  revalidatePath(`/jobs/${result.jobId}`);
  revalidatePath(`/jobs/${result.jobId}/letter`);
  redirect(
    `/letters?c=${conversationId}&attached=${encodeURIComponent(
      `${result.companyName} · ${result.jobTitle}`,
    )}`,
  );
}

export async function disconnect(formData: FormData) {
  await requireDashboardAuth();
  const conversationId = String(formData.get("conversationId") ?? "");
  if (!conversationId) redirect("/letters?error=missing+conversation+id");
  await disconnectConversation(conversationId);
  revalidatePath("/letters");
  redirect("/letters");
}

/**
 * Server-side pipeline search for the connect-a-job overlay (E2E finding:
 * the preloaded top-50 window misses most of the pipeline; search must query
 * the jobs table, not filter the preload).
 */
export async function searchOpportunities(
  query: string,
): Promise<Array<{ id: string; title: string; company: string; score: number | null; status: string; route: string | null }>> {
  await requireDashboardAuth();
  const text = query.trim().slice(0, 200);
  if (!text) return [];
  const { listOpportunities } = await import("@/steerable/queries/jobs");
  const { jobsListOpportunitiesParams } = await import("@/steerable/capabilities/meta/read-tools");
  const rows = await listOpportunities(jobsListOpportunitiesParams.parse({ text, limit: 50 }));
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    company: row.company,
    score: row.score,
    status: row.status,
    route: row.route,
  }));
}
