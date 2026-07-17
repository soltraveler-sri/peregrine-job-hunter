"use server";

import { revalidatePath } from "next/cache";
import { TRACK_STATUSES } from "@/db/schema";
import { requireDashboardAuth } from "@/lib/dashboard-auth";
import {
  createTrackedApplicationMutation,
  deleteTrackedApplicationMutation,
  setJobTrackStatusMutation,
  setTrackedApplicationStageMutation,
  updateTrackedApplicationMutation,
} from "@/core/mutations/tracker";

/**
 * Funnel tracker mutations — an ISOLATED operator overlay for the Intercepts
 * "Funnel" board. Two independent write surfaces:
 *   1. `tracked_applications` rows (manually-added roles the pipeline never saw)
 *   2. `jobs.track_status` (filing an existing pipeline job into the funnel)
 *
 * Neither touches any pipeline code path. Every action re-verifies the session
 * (defense-in-depth) and revalidates /intercepts WITHOUT redirecting — the
 * client board calls these in a transition, so Next refreshes the server data
 * while preserving the board's active tab/layout (DESIGN: mutating-data guide).
 *
 * Kept out of the pipeline `actions.ts` on purpose: no shared imports, no
 * chance of coupling the convenience feature to polling/enrichment.
 */

const TRACK_SET = new Set<string>(TRACK_STATUSES);
const TITLE_MAX = 200;
const COMPANY_MAX = 160;
const DESCRIPTION_MAX = 20_000;

function requireMutation<T>(result: T | null | undefined, target: string): T {
  if (!result) throw new Error(`${target} was not found; reload and try again.`);
  return result;
}

function parseStage(value: FormDataEntryValue | null): (typeof TRACK_STATUSES)[number] {
  const s = String(value ?? "");
  // Default to "saved" for an unknown/blank stage rather than throwing — this
  // is a cosmetic organizer, not a correctness-critical field.
  return TRACK_SET.has(s) ? (s as (typeof TRACK_STATUSES)[number]) : "saved";
}

// ---------------------------------------------------------------------------
// Manual applications (tracked_applications)
// ---------------------------------------------------------------------------

export async function createTrackedApplication(formData: FormData): Promise<void> {
  await requireDashboardAuth();
  const title = String(formData.get("title") ?? "")
    .trim()
    .slice(0, TITLE_MAX);
  if (!title) throw new Error("A job title is required.");
  const company = String(formData.get("company") ?? "")
    .trim()
    .slice(0, COMPANY_MAX);
  const description = String(formData.get("description") ?? "").slice(0, DESCRIPTION_MAX);
  const status = parseStage(formData.get("status"));

  requireMutation(
    await createTrackedApplicationMutation({ title, company, status, description }),
    "Tracked application",
  );
  revalidatePath("/intercepts");
}

export async function updateTrackedApplication(formData: FormData): Promise<void> {
  await requireDashboardAuth();
  const id = String(formData.get("id") ?? "");
  if (!id) throw new Error("Tracked application id is required.");
  const title = String(formData.get("title") ?? "")
    .trim()
    .slice(0, TITLE_MAX);
  if (!title) throw new Error("A job title is required.");
  const company = String(formData.get("company") ?? "")
    .trim()
    .slice(0, COMPANY_MAX);
  const description = String(formData.get("description") ?? "").slice(0, DESCRIPTION_MAX);
  const status = parseStage(formData.get("status"));

  requireMutation(
    await updateTrackedApplicationMutation({ id, title, company, status, description }),
    "Tracked application",
  );
  revalidatePath("/intercepts");
}

export async function setManualTrackStatus(formData: FormData): Promise<void> {
  await requireDashboardAuth();
  const id = String(formData.get("id") ?? "");
  if (!id) throw new Error("Tracked application id is required.");
  const status = parseStage(formData.get("status"));

  requireMutation(
    await setTrackedApplicationStageMutation({ id, status }),
    "Tracked application",
  );
  revalidatePath("/intercepts");
}

export async function deleteTrackedApplication(formData: FormData): Promise<void> {
  await requireDashboardAuth();
  const id = String(formData.get("id") ?? "");
  if (!id) throw new Error("Tracked application id is required.");
  requireMutation(await deleteTrackedApplicationMutation(id), "Tracked application");
  revalidatePath("/intercepts");
}

// ---------------------------------------------------------------------------
// Filing a pipeline job into (or out of) the funnel (jobs.track_status)
// ---------------------------------------------------------------------------

/**
 * Set or clear a pipeline job's funnel stage. `status="none"` (or any value
 * outside TRACK_STATUSES) clears it → the job leaves the funnel board. This is
 * the ONLY write to the jobs table in this feature, and it targets the inert
 * track_status column exclusively — pipeline fields are never touched.
 */
export async function setJobTrackStatus(formData: FormData): Promise<void> {
  await requireDashboardAuth();
  const jobId = String(formData.get("jobId") ?? "");
  if (!jobId) throw new Error("Job id is required.");
  const raw = String(formData.get("status") ?? "");
  if (raw !== "none" && !TRACK_SET.has(raw)) throw new Error("Invalid funnel stage.");
  const next = raw === "none" ? null : (raw as (typeof TRACK_STATUSES)[number]);

  requireMutation(await setJobTrackStatusMutation({ id: jobId, status: next }), "Job");
  revalidatePath("/intercepts");
}
