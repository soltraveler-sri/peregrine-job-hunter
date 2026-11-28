"use server";

import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getDb } from "@/db/client";
import {
  feedSources,
  TRACK_STATUSES,
} from "@/db/schema";
import { requireDashboardAuth } from "@/lib/dashboard-auth";
import {
  filterPolicySchema,
  freshnessPolicySchema,
  llmCapsSchema,
  seniorityPolicySchema,
} from "@/core/types";
import {
  clearImportReport,
  setScoringDirectives,
  applyGatePolicyOverrides,
  applyTracks,
  setSlackAlertChannel,
  setSteeringAutonomy,
  steeringAutonomySchema,
  setImportReport,
} from "@/core/settings";
import { ConfigFileError } from "@/core/config-file";
import { parseGatePolicyFile } from "@/core/scoring-gates";
import { parseTracksFile } from "@/core/tracks";
import { ingestWatchlistCsv } from "@/core/watchlist";
import { assertProfileReady, ProfileNotReadyError } from "@/llm/profile";
import { setJobStatusMutation } from "@/core/mutations/jobs";
import { setJobTrackStatusMutation } from "@/core/mutations/tracker";
import {
  addCompanyMutation,
  dismissDiscoveredMutation,
  promoteCompanyMutation,
  retryResolveMutation,
  updateCompanyMutation,
} from "@/core/mutations/watchlist";
import { triggerPollMutation } from "@/core/mutations/poll";
import { FeedSettingsInputError, mergeEditableFeedQuery } from "@/core/feed-settings";
import { managedFeedQuery } from "@/core/targeting";
import { getFilterPolicy } from "@/core/settings";
import type { FeedQuery } from "@/adapters/types";
import {
  setCapsMutation,
  setFilterPolicyMutation,
  setFreshnessMutation,
  setPollScheduleMutation,
  setSeniorityPolicyMutation,
  setTimezoneMutation,
  updateProfileMutation,
} from "@/core/mutations/settings";

/**
 * Dashboard mutations (docs/history/DESIGN.md §10). Every action re-verifies the session
 * (defense-in-depth behind the proxy + layout gates) and reports its result
 * through redirect query params — no client JS required.
 */

// ---------------------------------------------------------------------------
// Inbox / job detail
// ---------------------------------------------------------------------------

const TRIAGE_STATUSES = new Set(["applied", "dismissed", "archived", "new"]);

export async function setJobStatus(formData: FormData) {
  await requireDashboardAuth();
  const jobId = String(formData.get("jobId") ?? "");
  const status = String(formData.get("status") ?? "");
  if (!jobId) redirect("/intercepts?error=missing+job+id");
  if (!TRIAGE_STATUSES.has(status)) {
    redirect(`/jobs/${encodeURIComponent(jobId)}?error=invalid+triage+status`);
  }

  const updated = await setJobStatusMutation({
    id: jobId,
    status: status as "applied" | "dismissed" | "archived" | "new",
  });
  if (!updated) redirect(`/jobs/${encodeURIComponent(jobId)}?error=job+not+found`);
  revalidatePath(`/jobs/${jobId}`);
  revalidatePath("/intercepts");
  redirect(`/jobs/${jobId}?updated=${status}`);
}

const TRACK_STATUS_SET = new Set<string>(TRACK_STATUSES);

export async function setJobTrackStatusFromDetail(formData: FormData) {
  await requireDashboardAuth();
  const jobId = String(formData.get("jobId") ?? "");
  const raw = String(formData.get("status") ?? "");
  if (!jobId || (raw !== "none" && !TRACK_STATUS_SET.has(raw))) {
    redirect("/intercepts?error=invalid+funnel+input");
  }
  const status = raw === "none" ? null : (raw as (typeof TRACK_STATUSES)[number]);
  const updated = await setJobTrackStatusMutation({ id: jobId, status });
  if (!updated) redirect(`/jobs/${encodeURIComponent(jobId)}?error=job+not+found`);
  revalidatePath(`/jobs/${jobId}`);
  revalidatePath("/intercepts");
  redirect(`/jobs/${jobId}?trackUpdated=${encodeURIComponent(status ?? "untracked")}`);
}

// ---------------------------------------------------------------------------
// Watchlist
// ---------------------------------------------------------------------------

export async function addCompany(formData: FormData) {
  await requireDashboardAuth();
  const name = String(formData.get("name") ?? "").trim();
  const careersUrl = String(formData.get("careersUrl") ?? "").trim();
  const tier = String(formData.get("tier") ?? "B") === "A" ? "A" : "B";
  if (!careersUrl.startsWith("http")) {
    redirect("/watchlist?error=careers+url+must+be+an+http(s)+url");
  }

  const { row, detected } = await addCompanyMutation({
    name: name || undefined,
    careersUrl,
    tier,
  });

  revalidatePath("/watchlist");
  redirect(
    detected
      ? `/watchlist?added=${encodeURIComponent(row.name)}&ats=${detected.atsType}:${encodeURIComponent(detected.atsSlug)}&method=${detected.method}`
      : `/watchlist?added=${encodeURIComponent(row.name)}&ats=unresolved`,
  );
}

export async function updateCompany(formData: FormData) {
  await requireDashboardAuth();
  const id = String(formData.get("id") ?? "");
  const tier = String(formData.get("tier") ?? "B") === "A" ? "A" : "B";
  const status = String(formData.get("status") ?? "active") === "paused" ? "paused" : "active";
  const tags = String(formData.get("tags") ?? "")
    .split(";")
    .map((t) => t.trim())
    .filter(Boolean);
  if (!id) throw new Error("missing company id");

  const updated = await updateCompanyMutation({ id, tier, status, industryTags: tags });
  if (!updated) redirect("/watchlist?error=company+not+found+-+reload+and+try+again");
  revalidatePath("/watchlist");
  redirect("/watchlist?updated=1");
}

export async function retryResolve(formData: FormData) {
  await requireDashboardAuth();
  const id = String(formData.get("id") ?? "");
  const atsType = String(formData.get("atsType") ?? "");
  const atsSlug = String(formData.get("atsSlug") ?? "").trim();
  if (
    !id ||
    !atsSlug ||
    !["greenhouse", "lever", "ashby", "breezy", "smartrecruiters", "workday"].includes(atsType)
  ) {
    redirect("/watchlist?error=pick+an+ats+and+slug+to+re-probe");
  }

  const result = await retryResolveMutation({
    id,
    atsType: atsType as
      | "greenhouse"
      | "lever"
      | "ashby"
      | "breezy"
      | "smartrecruiters"
      | "workday",
    atsSlug,
  });
  if (result.ok && result.row) {
    revalidatePath("/watchlist");
    redirect(`/watchlist?reprobe=ok&ats=${atsType}:${encodeURIComponent(atsSlug)}`);
  }
  redirect(`/watchlist?reprobe=failed&ats=${atsType}:${encodeURIComponent(atsSlug)}`);
}

export async function bulkImport(formData: FormData) {
  await requireDashboardAuth();
  // Direct file upload wins over the paste textarea when both are present.
  const file = formData.get("csvfile");
  let csv = "";
  if (file instanceof File && file.size > 0) {
    if (file.size > 2 * 1024 * 1024) redirect("/watchlist?error=csv+must+be+under+2MB");
    csv = await file.text();
  } else {
    csv = String(formData.get("csv") ?? "");
  }
  // NOTE: redirect targets travel in the x-action-redirect HTTP header —
  // ASCII only (a literal em-dash here 500'd the whole action).
  if (!csv.trim()) redirect("/watchlist?error=empty+csv+-+upload+a+file+or+paste+rows");

  // Persisted report brackets the run: if the function dies mid-import
  // (timeout, crash) the "running" marker survives and the watchlist shows
  // the import as interrupted instead of silently losing rows.
  const startedAt = new Date().toISOString();
  await setImportReport({ status: "running", startedAt });

  let result: Awaited<ReturnType<typeof ingestWatchlistCsv>>;
  try {
    result = await ingestWatchlistCsv(csv);
  } catch {
    revalidatePath("/watchlist");
    redirect("/watchlist?error=csv+import+failed+-+no+silent+retry+was+attempted");
  }

  await setImportReport({
    status: "complete",
    startedAt,
    finishedAt: new Date().toISOString(),
    totalRows: result.totalRows,
    inserted: result.inserted,
    skippedByName: result.skippedByName,
    skippedByUrl: result.skippedByUrl,
    skippedNames: result.skippedNames,
    resolved: result.resolved,
    resolveFailed: result.resolveFailed,
    resolveBudgetExhausted: result.resolveBudgetExhausted,
    invalid: result.invalid.slice(0, 75),
    mapping: result.mapping,
  });
  revalidatePath("/watchlist");
  redirect("/watchlist");
}

export async function dismissImportReport() {
  await requireDashboardAuth();
  await clearImportReport();
  revalidatePath("/watchlist");
  redirect("/watchlist");
}

/**
 * Manual "Poll now" (DESIGN-V2 §5.6): run a poll immediately instead of waiting
 * for the next 10-minute cron tick — useful right after a CSV import adds targets.
 *
 * This is a latency convenience, not a correctness requirement: a newly-added
 * company's FIRST poll is automatically a baseline poll (no prior
 * lastSuccessAt), so its back-catalog is grounded silently and only genuinely
 * fresh postings can alert — whether that first poll happens here or on the
 * next cron tick. Bounded time budget so the action returns within platform
 * limits; companies not reached this pass continue on the next cron tick. Safe
 * to spam: the in-progress guard + fingerprint dedup prevent any re-flood.
 */
export async function triggerPoll() {
  await requireDashboardAuth();
  const result = await triggerPollMutation();

  revalidatePath("/watchlist");
  revalidatePath("/intercepts");
  if ("error" in result) {
    redirect(`/watchlist?pollError=${encodeURIComponent(result.error ?? "poll failed")}`);
  }
  if (result.skipped === "in_progress") {
    redirect("/watchlist?poll=in_progress");
  }
  redirect(
    `/watchlist?poll=ok&companies=${result.companiesPolled}&newjobs=${result.jobsNew}` +
      (result.outOfBudget ? "&partial=1" : ""),
  );
}

// ---------------------------------------------------------------------------
// Discovery (DESIGN-V2 §7): promote a feed-discovered company onto the
// watchlist, or dismiss the prospect.
// ---------------------------------------------------------------------------

export async function promoteCompany(formData: FormData) {
  await requireDashboardAuth();
  const id = String(formData.get("id") ?? "");
  const tier = String(formData.get("tier") ?? "B") === "A" ? "A" : "B";
  if (!id) throw new Error("missing company id");

  const result = await promoteCompanyMutation({ id, tier });
  if (!result) {
    redirect("/watchlist?error=company+is+not+in+the+discovery+queue");
  }

  revalidatePath("/watchlist");
  redirect(
    result.detected
      ? `/watchlist?promoted=${encodeURIComponent(result.row.name)}&ats=${result.detected.atsType}:${encodeURIComponent(result.detected.atsSlug)}&method=${result.detected.method}`
      : `/watchlist?promoted=${encodeURIComponent(result.row.name)}&ats=unresolved`,
  );
}

export async function dismissDiscovered(formData: FormData) {
  await requireDashboardAuth();
  const id = String(formData.get("id") ?? "");
  if (!id) throw new Error("missing company id");
  const dismissed = await dismissDiscoveredMutation({ id });
  if (!dismissed) {
    redirect("/watchlist?error=prospect+was+not+found+in+the+discovery+queue");
  }
  revalidatePath("/watchlist");
  redirect("/watchlist?dismissed=1");
}

// ---------------------------------------------------------------------------
// Feed source controls (DESIGN-V2 §7): the day-to-day feed knobs — enable/
// disable, interval, targeting (managed from the filter policy, or hand-
// edited) and spend. Not a JSON editor.
// ---------------------------------------------------------------------------

export async function updateFeedSource(formData: FormData) {
  await requireDashboardAuth();
  const id = String(formData.get("id") ?? "");
  if (!id) throw new Error("missing feed source id");
  const enabled = String(formData.get("enabled") ?? "false") === "true";
  const intervalMinutes = Number(formData.get("intervalMinutes"));
  const titlesRaw = String(formData.get("titles") ?? "");
  if (!Number.isInteger(intervalMinutes) || intervalMinutes < 1) {
    redirect("/ops?feedError=interval+must+be+a+positive+integer");
  }
  const db = getDb();
  const [src] = await db.select().from(feedSources).where(eq(feedSources.id, id)).limit(1);
  if (!src) redirect("/ops?feedError=feed+source+not+found");

  let nextQuery: Record<string, unknown>;
  try {
    // TheirStack-only fields are absent for other feeds and therefore remain
    // untouched. Fields that are present may also be intentionally cleared.
    const optional = (name: string) =>
      formData.get(name) !== null ? { [name]: String(formData.get(name)) } : {};
    nextQuery = mergeEditableFeedQuery(src.query as unknown as Record<string, unknown>, {
      titles: titlesRaw,
      ...optional("titlePatterns"),
      ...optional("titleExclude"),
      ...optional("titleExcludePatterns"),
      ...optional("industryIds"),
      ...optional("creditBudget"),
      ...optional("onsiteBackfill"),
      ...optional("pages"),
      ...optional("managed"),
    });
    // Handed (back) to the policy: regenerate its targeting now.
    if (nextQuery.managed === true) {
      const regenerated = managedFeedQuery(src.kind, await getFilterPolicy(), nextQuery as unknown as FeedQuery);
      if (regenerated) nextQuery = regenerated as unknown as Record<string, unknown>;
    }
  } catch (error) {
    const message =
      error instanceof FeedSettingsInputError ? error.message : "feed settings are invalid";
    redirect(`/ops?feedError=${encodeURIComponent(message)}`);
  }

  const updated = await db
    .update(feedSources)
    .set({
      enabled,
      intervalMinutes,
      query: nextQuery as unknown as typeof src.query,
    })
    .where(eq(feedSources.id, id))
    .returning({ id: feedSources.id });
  if (updated.length === 0) redirect("/ops?feedError=feed+source+not+found");
  revalidatePath("/ops");
  redirect("/ops?feedSaved=1");
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export async function savePolicy(formData: FormData) {
  await requireDashboardAuth();
  const raw = String(formData.get("policy") ?? "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    redirect(
      `/settings?policyError=${encodeURIComponent(`not valid JSON: ${error instanceof Error ? error.message : "parse error"}`)}`,
    );
  }
  const validated = filterPolicySchema.safeParse(parsed);
  if (!validated.success) {
    const issues = validated.error.issues
      .slice(0, 3)
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join(" · ");
    redirect(`/settings?policyError=${encodeURIComponent(issues)}`);
  }
  await setFilterPolicyMutation(validated.data);
  revalidatePath("/settings");
  redirect("/settings?saved=policy");
}

export async function saveCaps(formData: FormData) {
  await requireDashboardAuth();
  const agentRaw = formData.get("agentWeekly");
  const caps = llmCapsSchema.safeParse({
    classifierWeekly: Number(formData.get("classifierWeekly")),
    enrichmentWeekly: Number(formData.get("enrichmentWeekly")),
    // Optional in the form — the schema default (V5 §4.2) fills it when absent.
    ...(agentRaw != null ? { agentWeekly: Number(agentRaw) } : {}),
  });
  if (!caps.success) {
    redirect(`/settings?capsError=${encodeURIComponent("caps must be positive integers")}`);
  }
  await setCapsMutation(caps.data);
  revalidatePath("/settings");
  redirect("/settings?saved=caps");
}

/** Save the channel used by the configured Slack bot for alert posts. */
export async function saveSlackAlertChannel(formData: FormData) {
  await requireDashboardAuth();
  const channel = String(formData.get("slackAlertChannel") ?? "").trim();
  await setSlackAlertChannel(channel || null);
  revalidatePath("/settings");
  redirect("/settings?saved=slack");
}

export async function saveFreshness(formData: FormData) {
  await requireDashboardAuth();
  const parsed = freshnessPolicySchema.safeParse({
    maxIngestAgeHours: Number(formData.get("maxIngestAgeHours")),
    instantMaxAgeHours: Number(formData.get("instantMaxAgeHours")),
  });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    redirect(
      `/settings?freshnessError=${encodeURIComponent(issue ? `${issue.path.join(".")}: ${issue.message}` : "invalid freshness thresholds")}`,
    );
  }
  await setFreshnessMutation(parsed.data);
  revalidatePath("/settings");
  redirect("/settings?saved=freshness");
}

export async function saveSeniorityPolicy(formData: FormData) {
  await requireDashboardAuth();
  const parsed = seniorityPolicySchema.safeParse({
    smallCompanyCarveOut: formData.get("smallCompanyCarveOut") === "true",
    smallCompanyMaxEmployees: Number(formData.get("smallCompanyMaxEmployees")),
  });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    redirect(
      `/settings?seniorityError=${encodeURIComponent(
        issue ? `${issue.path.join(".")}: ${issue.message}` : "invalid seniority policy",
      )}`,
    );
  }
  await setSeniorityPolicyMutation(parsed.data);
  revalidatePath("/settings");
  redirect("/settings?saved=seniority+policy");
}

export async function savePollSchedule(formData: FormData) {
  await requireDashboardAuth();
  const { pollScheduleSchema } = await import("@/core/poll-schedule");
  const parsed = pollScheduleSchema.safeParse({
    businessHoursOnly: formData.get("businessHoursOnly") === "true",
    startHour: Number(formData.get("startHour")),
    endHour: Number(formData.get("endHour")),
    timezone: String(formData.get("timezone") ?? "").trim(),
    weekends: formData.get("weekends") === "true",
  });
  if (!parsed.success) {
    redirect(
      `/settings?scheduleError=${encodeURIComponent("start/end hours must be valid (0-24)")}`,
    );
  }
  if (parsed.data.endHour <= parsed.data.startHour) {
    redirect(
      `/settings?scheduleError=${encodeURIComponent("end hour must be after start hour")}`,
    );
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: parsed.data.timezone });
  } catch {
    redirect(
      `/settings?scheduleError=${encodeURIComponent(`"${parsed.data.timezone}" is not a valid IANA timezone`)}`,
    );
  }
  await setPollScheduleMutation(parsed.data);
  revalidatePath("/settings");
  redirect("/settings?saved=schedule");
}

export async function saveTimezone(formData: FormData) {
  await requireDashboardAuth();
  const tz = String(formData.get("timezone") ?? "").trim();
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
  } catch {
    redirect(`/settings?tzError=${encodeURIComponent(`"${tz}" is not a valid IANA timezone`)}`);
  }
  await setTimezoneMutation(tz);
  revalidatePath("/settings");
  redirect("/settings?saved=timezone");
}

export async function saveSteeringAutonomy(formData: FormData) {
  await requireDashboardAuth();
  const selected = String(formData.get("userMinimumMode") ?? "");
  const parsed = steeringAutonomySchema.safeParse({
    userMinimumMode: selected === "default" ? null : selected,
  });
  if (!parsed.success) {
    redirect("/settings?steeringError=invalid+steering+autonomy+preference");
  }
  await setSteeringAutonomy(parsed.data);
  revalidatePath("/settings");
  redirect("/settings?saved=steering+autonomy");
}

export async function saveScoringDirectives(formData: FormData) {
  await requireDashboardAuth();
  const markdown = String(formData.get("markdown") ?? "");
  await setScoringDirectives(markdown);
  revalidatePath("/settings");
  redirect("/settings?saved=scoring+directives");
}

/** A config-file validation failure as one short query-string message. */
function configErrorMessage(error: unknown): string {
  if (error instanceof ConfigFileError) return error.issues.slice(0, 4).join(" · ");
  return error instanceof Error ? error.message : String(error);
}

/**
 * Tracks: the whole list, validated like `tracks.json` (the same parser), so
 * the dashboard and the file can never disagree about what is valid.
 */
export async function saveTracks(formData: FormData) {
  await requireDashboardAuth();
  const raw = String(formData.get("tracks") ?? "");
  let message: string | null = null;
  try {
    await applyTracks(parseTracksFile(raw));
  } catch (error) {
    message = configErrorMessage(error);
  }
  if (message) redirect(`/settings?tracksError=${encodeURIComponent(message.slice(0, 600))}`);
  revalidatePath("/settings");
  redirect("/settings?saved=tracks");
}

/** Gate-policy overrides, validated like `gate-policy.json`. `{}` restores the defaults. */
export async function saveGatePolicy(formData: FormData) {
  await requireDashboardAuth();
  const raw = String(formData.get("overrides") ?? "");
  let message: string | null = null;
  try {
    await applyGatePolicyOverrides(parseGatePolicyFile(raw.trim() ? raw : "{}"));
  } catch (error) {
    message = configErrorMessage(error);
  }
  if (message) redirect(`/settings?gatePolicyError=${encodeURIComponent(message.slice(0, 600))}`);
  revalidatePath("/settings");
  redirect("/settings?saved=gate+policy");
}

export async function saveProfile(formData: FormData) {
  await requireDashboardAuth();
  const markdown = String(formData.get("markdown") ?? "");
  // Save unconditionally — blocking on validation would discard the user's
  // in-progress edits on every failed attempt. Enrichment already gates on
  // assertProfileReady at runtime; a soft warning here is enough.
  let profileWarning: string | null = null;
  try {
    assertProfileReady(markdown);
  } catch (error) {
    profileWarning =
      error instanceof ProfileNotReadyError ? error.message : "profile failed validation";
  }
  await updateProfileMutation(markdown);
  revalidatePath("/settings");
  if (profileWarning) {
    redirect(
      `/settings?saved=profile&profileWarning=${encodeURIComponent(profileWarning.slice(0, 300))}`,
    );
  }
  redirect("/settings?saved=profile");
}
