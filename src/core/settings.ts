import { eq } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "@/db/client";
import { resolveLlmConfig } from "@/llm/model-config";
import { settings } from "@/db/schema";
import {
  DEFAULT_FILTER_POLICY,
  DEFAULT_FRESHNESS_POLICY,
  DEFAULT_LLM_CAPS,
  DEFAULT_LLM_MODELS,
  DEFAULT_SENIORITY_POLICY,
  filterPolicySchema,
  freshnessPolicySchema,
  llmCapsSchema,
  llmModelsSchema,
  operatorProfileSchema,
  seniorityPolicySchema,
  type FilterPolicy,
  type FreshnessPolicy,
  type LlmCaps,
  type LlmModels,
  type OperatorProfile,
  type SeniorityPolicy,
} from "./types";
import { DEFAULT_POLL_SCHEDULE, pollScheduleSchema, type PollSchedule } from "./poll-schedule";

/**
 * Settings access (DESIGN.md §4.3 settings table). Every value is validated
 * through its Zod schema on both read and write — a corrupted row fails
 * loudly here instead of silently misconfiguring the pipeline.
 */

export const SETTING_KEYS = {
  filterPolicy: "filterPolicy",
  freshnessPolicy: "freshnessPolicy",
  llmCaps: "llmCaps",
  llmModels: "llmModels",
  operatorProfile: "operatorProfile",
  scoringDirectives: "scoringDirectives",
  seniorityPolicy: "seniorityPolicy",
  timezone: "timezone",
  /** Heartbeat marker: set on every digest cron run, even empty ones. */
  lastDigestRunAt: "lastDigestRunAt",
  /** Last bulk CSV import report — written at import start ("running") and completion, shown on /watchlist until dismissed. */
  lastImportReport: "lastImportReport",
  /** Polling schedule: business-hours window + weekend toggle (DESIGN.md §8). */
  pollSchedule: "pollSchedule",
  /** The operator's lower-only steering autonomy preference (STEERABLE_INTEGRATION.md §5). */
  steeringAutonomy: "steeringAutonomy",
  /** TTL-bounded operator approvals for a single cookie-session steering surface. */
  steeringGrants: "steeringGrants",
  /** Letter Workspace custom instructions (do's/don'ts) for the chat author (V5 §3.5). */
  letterInstructions: "letter_instructions",
  /** Phase-2 Slack cover-letter toggle (created now per V5 §3.5; unused in Phase 1). */
  slackCoverLetterEnabled: "slack_cover_letter_enabled",
  /** Phase-2 Slack alert channel id for threaded posts (V5 §3.5). */
  slackAlertChannel: "slack_alert_channel",
} as const;

export const DEFAULT_TIMEZONE = "America/New_York";

const timezoneSchema = z.string().min(1);

const steeringAutonomyModeSchema = z.enum(["Optimistic chain", "Gated suffix", "Plan preview"]);

/**
 * This setting can only add a minimum mode floor to the developer posture.
 * `null` means use the creative-tool default; it is never a raise path.
 */
export const steeringAutonomySchema = z.object({
  userMinimumMode: steeringAutonomyModeSchema.nullable(),
});

export type SteeringAutonomySetting = z.infer<typeof steeringAutonomySchema>;

export async function getSteeringAutonomy(): Promise<SteeringAutonomySetting> {
  return (
    (await readSetting(SETTING_KEYS.steeringAutonomy, steeringAutonomySchema)) ?? {
      userMinimumMode: null,
    }
  );
}

export async function setSteeringAutonomy(setting: SteeringAutonomySetting): Promise<void> {
  await writeSetting(SETTING_KEYS.steeringAutonomy, steeringAutonomySchema, setting);
}

export async function getTimezone(): Promise<string> {
  const tz = await readSetting(SETTING_KEYS.timezone, timezoneSchema);
  return tz ?? DEFAULT_TIMEZONE;
}


/**
 * Letter Workspace custom instructions (V5 §3.5) — the user's do's/don'ts for
 * the generative chat author. Bounded so it can never blow the system
 * prompt budget.
 */
export const LETTER_INSTRUCTIONS_MAX_CHARS = 8000;

export const letterInstructionsSchema = z.object({
  markdown: z.string().max(LETTER_INSTRUCTIONS_MAX_CHARS),
  updatedAt: z.string(),
});

export type LetterInstructions = z.infer<typeof letterInstructionsSchema>;

export async function getLetterInstructions(): Promise<LetterInstructions> {
  return (
    (await readSetting(SETTING_KEYS.letterInstructions, letterInstructionsSchema)) ?? {
      markdown: "",
      updatedAt: "",
    }
  );
}

export async function setLetterInstructions(markdown: string): Promise<void> {
  await writeSetting(SETTING_KEYS.letterInstructions, letterInstructionsSchema, {
    markdown: markdown.slice(0, LETTER_INSTRUCTIONS_MAX_CHARS),
    updatedAt: new Date().toISOString(),
  });
}

/**
 * Phase-2 Slack cover-letter toggle (V5 §3.5, §5.6). DB-backed, default OFF.
 * Gates BOTH the extra "Cover letter" button on instant alerts and the
 * interactive Slack handlers. The owner's instance keeps this off; nothing in
 * the alert path changes while it is off (invariant, §8 / closure #8).
 */
const slackCoverLetterEnabledSchema = z.boolean();

export async function getSlackCoverLetterEnabled(): Promise<boolean> {
  return (
    (await readSetting(SETTING_KEYS.slackCoverLetterEnabled, slackCoverLetterEnabledSchema)) ??
    false
  );
}

export async function setSlackCoverLetterEnabled(enabled: boolean): Promise<void> {
  await writeSetting(
    SETTING_KEYS.slackCoverLetterEnabled,
    slackCoverLetterEnabledSchema,
    enabled,
  );
}

/**
 * The channel id instant alerts post into via chat.postMessage when the Slack
 * app is configured (V5 §3.5, §5.4). Required for threading — without it the
 * bot path cannot attach a "Cover letter" thread and the send falls back to the
 * webhook. Null when unset.
 */
const slackAlertChannelSchema = z.string().min(1);

export async function getSlackAlertChannel(): Promise<string | null> {
  return (await readSetting(SETTING_KEYS.slackAlertChannel, slackAlertChannelSchema)) ?? null;
}

export async function setSlackAlertChannel(channel: string | null): Promise<void> {
  const trimmed = channel?.trim();
  if (!trimmed) {
    await deleteSetting(SETTING_KEYS.slackAlertChannel);
    return;
  }
  await writeSetting(SETTING_KEYS.slackAlertChannel, slackAlertChannelSchema, trimmed);
}

/**
 * Persisted bulk-import report. Written BEFORE ingestion starts (status
 * "running") and replaced on completion — so an import killed mid-run by a
 * function timeout is still visible on the watchlist as interrupted instead
 * of silently losing rows. Cleared by the operator's dismiss button.
 */
export const importReportSchema = z.object({
  status: z.enum(["running", "complete"]),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
  totalRows: z.number().int().optional(),
  inserted: z.number().int().optional(),
  skippedByName: z.number().int().optional(),
  skippedByUrl: z.number().int().optional(),
  skippedNames: z.array(z.string()).optional(),
  resolved: z.number().int().optional(),
  resolveFailed: z.number().int().optional(),
  resolveBudgetExhausted: z.boolean().optional(),
  invalid: z.array(z.object({ line: z.number().int(), message: z.string() })).optional(),
  mapping: z.string().optional(),
});

export type ImportReport = z.infer<typeof importReportSchema>;

/**
 * A "running" marker older than this means the import function died mid-run
 * (timeout/crash) — the report is surfaced as interrupted and re-uploading the
 * same file is safe (dedup makes ingestion idempotent).
 */
export const IMPORT_STALE_MS = 10 * 60 * 1000;

export interface ImportReportView {
  /**
   * Whether the disclosure holding the CSV import form should default to open.
   * True whenever ANY report is present (running, interrupted, or complete) so
   * a finished import never leaves the form hidden behind a re-collapsed
   * disclosure — the operator can always run another import immediately.
   */
  formOpen: boolean;
  /** A "running" report past the interruption window: the import was cut off. */
  staleRunning: boolean;
}

/**
 * Presentation state for the last-import report. Pure (no DB/clock coupling
 * beyond the injected `now`) so the "report never blocks the next import"
 * guarantee is unit-testable. The report is INFORMATION, not a gate: its
 * presence opens the form rather than replacing it.
 */
export function importReportView(
  report: ImportReport | null,
  now: Date = new Date(),
): ImportReportView {
  return {
    formOpen: report !== null,
    staleRunning:
      report?.status === "running" &&
      now.getTime() - new Date(report.startedAt).getTime() > IMPORT_STALE_MS,
  };
}

export async function getImportReport(): Promise<ImportReport | null> {
  return readSetting(SETTING_KEYS.lastImportReport, importReportSchema);
}

export async function setImportReport(report: ImportReport): Promise<void> {
  await writeSetting(SETTING_KEYS.lastImportReport, importReportSchema, report);
}

export async function clearImportReport(): Promise<void> {
  const db = getDb();
  await db.delete(settings).where(eq(settings.key, SETTING_KEYS.lastImportReport));
}

export async function readSetting<S extends z.ZodType>(
  key: string,
  schema: S,
): Promise<z.infer<S> | null> {
  const db = getDb();
  const rows = await db.select().from(settings).where(eq(settings.key, key)).limit(1);
  if (rows.length === 0) return null;
  return schema.parse(rows[0].value);
}

export async function writeSetting<S extends z.ZodType>(
  key: string,
  schema: S,
  // INPUT type: a schema with `.default()` (e.g. llmCaps.agentWeekly) accepts
  // the field being omitted here; `.parse` fills it before persistence.
  value: z.input<S>,
): Promise<void> {
  const validated = schema.parse(value);
  const db = getDb();
  await db
    .insert(settings)
    .values({ key, value: validated })
    .onConflictDoUpdate({ target: settings.key, set: { value: validated } });
}

/** Removes a validated KV setting so an undo can restore a genuinely absent prior value. */
export async function deleteSetting(key: string): Promise<void> {
  const db = getDb();
  await db.delete(settings).where(eq(settings.key, key));
}

export async function getFilterPolicy(): Promise<FilterPolicy> {
  const policy = await readSetting(SETTING_KEYS.filterPolicy, filterPolicySchema);
  if (!policy) {
    throw new Error(
      "Filter policy missing from settings — run `npm run db:seed-settings` first.",
    );
  }
  return policy;
}

/** Routing and feed defaults for senior-title handling. */
export async function getSeniorityPolicy(): Promise<SeniorityPolicy> {
  const policy = await readSetting(SETTING_KEYS.seniorityPolicy, seniorityPolicySchema);
  return policy ?? DEFAULT_SENIORITY_POLICY;
}

export async function setSeniorityPolicy(policy: SeniorityPolicy): Promise<void> {
  await writeSetting(SETTING_KEYS.seniorityPolicy, seniorityPolicySchema, policy);
}

/**
 * Freshness thresholds (DESIGN-V2 §5.6). Defaults when unset, so the gate is
 * always active even before the row is seeded; operator-editable in Settings.
 */
export async function getFreshnessPolicy(): Promise<FreshnessPolicy> {
  const policy = await readSetting(SETTING_KEYS.freshnessPolicy, freshnessPolicySchema);
  return policy ?? DEFAULT_FRESHNESS_POLICY;
}

export async function getLlmCaps(): Promise<LlmCaps> {
  try {
    const caps = await readSetting(SETTING_KEYS.llmCaps, llmCapsSchema);
    return caps ?? DEFAULT_LLM_CAPS;
  } catch {
    // A pre-weekly row ({classifierDaily, enrichmentDaily}) or any otherwise
    // invalid value fails the schema — fall back to the weekly defaults until
    // a user saves new values, rather than throwing and stalling polls.
    return DEFAULT_LLM_CAPS;
  }
}

export async function getPollSchedule(): Promise<PollSchedule> {
  try {
    const schedule = await readSetting(SETTING_KEYS.pollSchedule, pollScheduleSchema);
    return schedule ?? DEFAULT_POLL_SCHEDULE;
  } catch {
    return DEFAULT_POLL_SCHEDULE;
  }
}

export async function setPollSchedule(schedule: PollSchedule): Promise<void> {
  await writeSetting(SETTING_KEYS.pollSchedule, pollScheduleSchema, schedule);
}

/**
 * Models are env-configured, not KV-configured: resolution is env var ->
 * default via src/llm/model-config.ts,
 * so a Vercel env change is all it takes. The legacy `llmModels` settings key
 * is no longer read. Efforts live in the same resolver; call sites needing
 * effort use resolveLlmConfig()/effortConfig() directly.
 */
export async function getLlmModels(): Promise<LlmModels> {
  const config = resolveLlmConfig();
  return {
    agent: config.agent.model,
    enrichment: config.enrichment.model,
    classifier: config.classifier.model,
  };
}

/**
 * Operator profile (DESIGN.md §8 + PR-4 amendment): DB-backed so the
 * dashboard (PR-6) can edit it without code changes. The repo file
 * /operator/operator-profile.md is the seed/template only — runtime never
 * reads the filesystem.
 */
export async function getOperatorProfile(): Promise<OperatorProfile | null> {
  return readSetting(SETTING_KEYS.operatorProfile, operatorProfileSchema);
}

export async function setOperatorProfile(markdown: string): Promise<void> {
  await writeSetting(SETTING_KEYS.operatorProfile, operatorProfileSchema, {
    markdown,
    updatedAt: new Date().toISOString(),
  });
}

/**
 * Optional scoring calibration layered next to the profile. Empty or absent
 * markdown is valid and is omitted from enrichment prompts entirely.
 */
export const scoringDirectivesSchema = z.string();

export async function getScoringDirectives(): Promise<string> {
  return (await readSetting(SETTING_KEYS.scoringDirectives, scoringDirectivesSchema)) ?? "";
}

export async function setScoringDirectives(markdown: string): Promise<void> {
  await writeSetting(SETTING_KEYS.scoringDirectives, scoringDirectivesSchema, markdown);
}

/**
 * Seed defaults on first run (idempotent — existing values are never
 * overwritten, so operator edits survive re-seeding).
 */
export async function seedDefaultSettings(): Promise<{ seeded: string[] }> {
  const db = getDb();
  const seeded: string[] = [];

  const defaults: Array<{ key: string; value: unknown }> = [
    { key: SETTING_KEYS.filterPolicy, value: filterPolicySchema.parse(DEFAULT_FILTER_POLICY) },
    {
      key: SETTING_KEYS.freshnessPolicy,
      value: freshnessPolicySchema.parse(DEFAULT_FRESHNESS_POLICY),
    },
    { key: SETTING_KEYS.llmCaps, value: llmCapsSchema.parse(DEFAULT_LLM_CAPS) },
    { key: SETTING_KEYS.llmModels, value: llmModelsSchema.parse(DEFAULT_LLM_MODELS) },
    {
      key: SETTING_KEYS.seniorityPolicy,
      value: seniorityPolicySchema.parse(DEFAULT_SENIORITY_POLICY),
    },
    { key: SETTING_KEYS.timezone, value: DEFAULT_TIMEZONE },
    { key: SETTING_KEYS.pollSchedule, value: pollScheduleSchema.parse(DEFAULT_POLL_SCHEDULE) },
  ];

  for (const { key, value } of defaults) {
    const inserted = await db
      .insert(settings)
      .values({ key, value })
      .onConflictDoNothing({ target: settings.key })
      .returning({ key: settings.key });
    if (inserted.length > 0) seeded.push(key);
  }

  return { seeded };
}
