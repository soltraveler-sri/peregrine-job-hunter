import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import type { ConfigState, DoctorDeps, LastPoll, MigrationState, ServiceState } from "./doctor";
import { LAUNCHD_LABEL, SYSTEMD_UNIT, localPort } from "./service";

/**
 * The real probes behind `npm run doctor`. Database modules are imported
 * lazily, so a missing DATABASE_URL is reported instead of crashing.
 */

const ENV_KEYS = [
  "DATABASE_URL",
  "DASHBOARD_PASSWORD",
  "CRON_SECRET",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "SLACK_WEBHOOK_URL",
  "SLACK_BOT_TOKEN",
  "THEIRSTACK_API_KEY",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "GOOGLE_ALLOWED_EMAILS",
  "APP_BASE_URL",
  "CLAUDE_BIN",
] as const;

/** Schema problems, one per line, with no values (zod messages never include them). */
async function envErrors(env: NodeJS.ProcessEnv): Promise<string[]> {
  const { getEnv, resetEnvCacheForTests } = await import("@/env");
  resetEnvCacheForTests();
  try {
    getEnv();
    return [];
  } catch (error) {
    const lines = (error instanceof Error ? error.message : String(error))
      .split("\n")
      .map((line) => line.replace(/^\s*-\s*/, "").trim())
      .filter((line) => line && !line.startsWith("Invalid environment"));
    // A missing DATABASE_URL is already reported as missing.
    return lines.filter((line) => !(line.startsWith("DATABASE_URL") && !env.DATABASE_URL));
  }
}

function run(command: string, args: string[]): { status: number | null; stdout: string } {
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 5_000 });
  return { status: result.error ? null : result.status, stdout: result.stdout ?? "" };
}

export async function serviceState(env: NodeJS.ProcessEnv = process.env): Promise<ServiceState> {
  const port = localPort(env);
  let manager: ServiceState["manager"] = null;
  let installed = false;
  let running = false;
  if (process.platform === "darwin") {
    manager = "launchd";
    const uid = process.getuid?.() ?? 0;
    const printed = run("launchctl", ["print", `gui/${uid}/${LAUNCHD_LABEL}`]);
    installed = printed.status === 0;
    running = installed && /state\s*=\s*running/.test(printed.stdout);
  } else if (process.platform === "linux") {
    manager = "systemd";
    installed = run("systemctl", ["--user", "is-enabled", SYSTEMD_UNIT]).status === 0;
    running = run("systemctl", ["--user", "is-active", SYSTEMD_UNIT]).status === 0;
  }
  let httpUp = false;
  try {
    await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(3_000) });
    httpUp = true;
  } catch {
    httpUp = false;
  }
  return { manager, installed, running, httpUp, port };
}

async function migrations(cwd: string): Promise<MigrationState> {
  const journal = JSON.parse(readFileSync(join(cwd, "src/db/migrations/meta/_journal.json"), "utf8")) as {
    entries: unknown[];
  };
  const { getDb } = await import("@/db/client");
  try {
    const result = await getDb().execute(sql`select count(*)::int as count from drizzle.__drizzle_migrations`);
    const rows = (result as unknown as { rows: Array<{ count: number }> }).rows;
    return { applied: Number(rows[0]?.count ?? 0), expected: journal.entries.length };
  } catch (error) {
    if (/does not exist/i.test(error instanceof Error ? error.message : String(error))) {
      return { applied: null, expected: journal.entries.length };
    }
    throw error;
  }
}

async function configState(cwd: string, now: Date): Promise<ConfigState> {
  const settings = await import("@/core/settings");
  const { filterPolicySchema } = await import("@/core/types");
  const { pollWindowState } = await import("@/core/poll-schedule");
  const { configFileSpec, looksLikeExample, valueHash } = await import("./config-sync");
  const { DEFAULT_TRACKS } = await import("@/core/tracks");
  const { getDb } = await import("@/db/client");
  const { companies, feedSources } = await import("@/db/schema");
  const { eq, count } = await import("drizzle-orm");
  const db = getDb();

  const policy = await settings.readSetting(settings.SETTING_KEYS.filterPolicy, filterPolicySchema);
  const profile = await settings.getOperatorProfile();
  let ready = Boolean(profile);
  if (profile) {
    const { assertProfileReady } = await import("@/llm/profile");
    try {
      assertProfileReady(profile.markdown);
    } catch {
      ready = false;
    }
  }

  const targetingSpec = configFileSpec("targeting");
  let targetingIsExample = false;
  const examplePath = join(cwd, "operator/examples/targeting.json");
  if (policy && existsSync(examplePath)) {
    try {
      const example = targetingSpec.parse(readFileSync(examplePath, "utf8"));
      targetingIsExample = valueHash(targetingSpec, example) === valueHash(targetingSpec, policy);
    } catch {
      targetingIsExample = false;
    }
  }

  const tracks = await settings.getTracks();
  const tracksSpec = configFileSpec("tracks");
  const schedule = await settings.getPollSchedule();
  const feeds = await db
    .select({ kind: feedSources.kind, displayName: feedSources.displayName, enabled: feedSources.enabled })
    .from(feedSources);
  const [active] = await db.select({ n: count() }).from(companies).where(eq(companies.status, "active"));

  return {
    filterPolicySeeded: Boolean(policy),
    profile: {
      present: Boolean(profile),
      example: profile ? looksLikeExample(configFileSpec("profile"), profile.markdown) : false,
      ready,
    },
    titleIncludeCount: policy?.title.include.length ?? 0,
    targetingIsExample,
    tracks: {
      count: tracks.length,
      enabled: tracks.filter((track) => track.enabled).length,
      isDefault: valueHash(tracksSpec, tracks) === valueHash(tracksSpec, DEFAULT_TRACKS),
    },
    feedSources: feeds,
    activeCompanies: Number(active?.n ?? 0),
    slackAlertChannel: await settings.getSlackAlertChannel(),
    pollSchedule: schedule,
    pollWindowOpen: pollWindowState(schedule, now).open,
  };
}

async function lastPoll(): Promise<LastPoll | null> {
  const { getDb } = await import("@/db/client");
  const { pollRuns } = await import("@/db/schema");
  const { desc } = await import("drizzle-orm");
  const [run] = await getDb().select().from(pollRuns).orderBy(desc(pollRuns.startedAt)).limit(1);
  if (!run) return null;
  return {
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    errors: run.errors.length,
    companiesPolled: run.companiesPolled,
    jobsNew: run.jobsNew + run.jobsNewFeed,
  };
}

async function slackTest(): Promise<{ ok: boolean; mode: string; error?: string }> {
  const { resolveSlackTransport, sendViaTransport, dashboardBaseUrl } = await import("@/notify/slack");
  const transport = await resolveSlackTransport();
  if (transport.mode === "none") return { ok: false, mode: "none", error: "no Slack webhook or bot channel configured" };
  const text = "Peregrine test message: Slack is connected.";
  const result = await sendViaTransport(
    {
      text,
      blocks: [
        { type: "section", text: { type: "mrkdwn", text: `*${text}*\nMatches will arrive here. Dashboard: ${dashboardBaseUrl()}` } },
      ],
    },
    transport,
  );
  return { ok: result.ok, mode: transport.mode, ...(result.error ? { error: result.error.slice(0, 200) } : {}) };
}

export async function liveDoctorDeps(options: { slackTest: boolean; cwd?: string }): Promise<DoctorDeps> {
  const cwd = options.cwd ?? process.cwd();
  const env = process.env;
  const { checkClaudeCli } = await import("@/llm/claude-cli");
  const { providerForModel, resolveLlmConfig } = await import("@/llm/model-config");
  const now = new Date();
  return {
    nodeVersion: process.versions.node,
    env: Object.fromEntries(ENV_KEYS.map((key) => [key, Boolean(env[key]?.trim())])),
    envErrors: await envErrors(env),
    envFileExists: existsSync(join(cwd, ".env.local")),
    localConfigDirExists: existsSync(join(cwd, "operator/local")),
    llmConfig: resolveLlmConfig(env),
    providerForModel,
    dbPing: async () => {
      const { getDb } = await import("@/db/client");
      await Promise.race([
        getDb().execute(sql`select 1`),
        new Promise((_, reject) => setTimeout(() => reject(new Error("timed out after 8 s")), 8_000).unref()),
      ]);
    },
    migrations: () => migrations(cwd),
    configState: () => configState(cwd, now),
    lastPoll,
    checkClaudeCli: () => checkClaudeCli(),
    serviceState: () => serviceState(env),
    ...(options.slackTest ? { slackTest } : {}),
    now,
  };
}
