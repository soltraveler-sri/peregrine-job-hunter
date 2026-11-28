import type { ClaudeCliStatus } from "@/llm/claude-cli";
import type { LlmConfig, LlmProvider } from "@/llm/model-config";

/**
 * `npm run doctor`: is this install ready, and if not, what to do next.
 *
 * Every check is a pure function of what `DoctorDeps` reports, so the logic is
 * tested without a database, a network or a `claude` binary; `doctor-live.ts`
 * supplies the real probes. Secret values are never read into a result:
 * environment checks report presence only.
 */

export type CheckStatus = "ok" | "warn" | "fail" | "skip";

export interface DoctorCheck {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
  /** The next step, when there is one. */
  fix?: string;
}

export interface DoctorReport {
  ok: boolean;
  failures: number;
  warnings: number;
  checks: DoctorCheck[];
}

export interface MigrationState {
  /** Null when the migrations table does not exist yet. */
  applied: number | null;
  expected: number;
}

export interface ConfigState {
  filterPolicySeeded: boolean;
  profile: { present: boolean; example: boolean; ready: boolean };
  /** Number of title.include terms in the stored targeting. */
  titleIncludeCount: number;
  targetingIsExample: boolean;
  tracks: { count: number; enabled: number; isDefault: boolean };
  feedSources: Array<{ kind: string; displayName: string; enabled: boolean }>;
  activeCompanies: number;
  slackAlertChannel: string | null;
  pollSchedule: { businessHoursOnly: boolean; startHour: number; endHour: number; timezone: string; weekends: boolean };
  pollWindowOpen: boolean;
}

export interface LastPoll {
  startedAt: Date;
  finishedAt: Date | null;
  errors: number;
  companiesPolled: number;
  jobsNew: number;
}

export interface ServiceState {
  /** "launchd" | "systemd" | null when the platform has neither. */
  manager: "launchd" | "systemd" | null;
  installed: boolean;
  running: boolean;
  /** Whether the dashboard answered on the local port. */
  httpUp: boolean;
  port: number;
}

export interface DoctorDeps {
  nodeVersion: string;
  /** Presence of each environment variable (true when set and non-empty). */
  env: Record<string, boolean>;
  /** Problems the environment schema reports (messages carry no values). */
  envErrors: string[];
  envFileExists: boolean;
  localConfigDirExists: boolean;
  llmConfig: LlmConfig;
  providerForModel(model: string): LlmProvider;
  dbPing(): Promise<void>;
  migrations(): Promise<MigrationState>;
  configState(): Promise<ConfigState>;
  lastPoll(): Promise<LastPoll | null>;
  checkClaudeCli(): Promise<ClaudeCliStatus>;
  serviceState(): Promise<ServiceState>;
  /** Present only with --slack-test: sends one message and reports the outcome. */
  slackTest?: () => Promise<{ ok: boolean; mode: string; error?: string }>;
  now: Date;
}

export const MIN_NODE = [20, 9] as const;

export function nodeVersionOk(version: string): boolean {
  const [major, minor] = version.replace(/^v/, "").split(".").map(Number);
  return major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]);
}

const REQUIRED_ENV = ["DATABASE_URL", "DASHBOARD_PASSWORD", "CRON_SECRET"] as const;

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // A connection error can echo the connection string; never print one.
  return message.replace(/postgres(?:ql)?:\/\/\S+/gi, "<DATABASE_URL>").split("\n")[0].slice(0, 200);
}

function minutesAgo(then: Date, now: Date): number {
  return Math.round((now.getTime() - then.getTime()) / 60_000);
}

function ago(then: Date, now: Date): string {
  const minutes = minutesAgo(then, now);
  if (minutes < 90) return `${minutes} min ago`;
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h ago`;
  return `${Math.round(minutes / 1440)} days ago`;
}

export async function runDoctor(deps: DoctorDeps): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const add = (check: DoctorCheck) => checks.push(check);

  // --- Node -----------------------------------------------------------------
  add(
    nodeVersionOk(deps.nodeVersion)
      ? { id: "node", label: "Node.js", status: "ok", detail: deps.nodeVersion }
      : {
          id: "node",
          label: "Node.js",
          status: "fail",
          detail: `${deps.nodeVersion} is older than ${MIN_NODE.join(".")}`,
          fix: "Install Node.js 20.9 or newer (22 LTS recommended), then `npm ci`.",
        },
  );

  // --- Environment ----------------------------------------------------------
  const missing = REQUIRED_ENV.filter((key) => !deps.env[key]);
  if (missing.length === 0 && deps.envErrors.length === 0) {
    add({ id: "env", label: "Environment", status: "ok", detail: `${REQUIRED_ENV.join(", ")} set` });
  } else {
    const problems = [...missing.map((key) => `${key} is not set`), ...deps.envErrors];
    add({
      id: "env",
      label: "Environment",
      status: "fail",
      detail: problems.join("; "),
      fix: deps.envFileExists
        ? "Fill the missing values in .env.local (see .env.example; generate secrets with `openssl rand -hex 32`)."
        : "Create .env.local: `cp .env.example .env.local`, then fill DATABASE_URL, DASHBOARD_PASSWORD and CRON_SECRET.",
    });
  }

  // --- Models ---------------------------------------------------------------
  const slots = (["enrichment", "classifier", "agent"] as const).map((slot) => ({
    slot,
    model: deps.llmConfig[slot].model,
    provider: deps.providerForModel(deps.llmConfig[slot].model),
  }));
  const keyFor: Record<LlmProvider, string | null> = {
    "claude-cli": null,
    anthropic: "ANTHROPIC_API_KEY",
    openai: "OPENAI_API_KEY",
  };
  for (const { slot, model, provider } of slots) {
    const key = keyFor[provider];
    const label = `Model slot: ${slot}`;
    if (!key || deps.env[key]) {
      add({ id: `model-${slot}`, label, status: "ok", detail: `${model} (${provider})` });
    } else if (slot === "agent") {
      add({
        id: `model-${slot}`,
        label,
        status: "warn",
        detail: `${model} needs ${key}; without it only the dashboard's multi-step steering requests are unavailable`,
        fix: `Optional: set ${key} in .env.local, or ignore this.`,
      });
    } else {
      add({
        id: `model-${slot}`,
        label,
        status: "fail",
        detail: `${model} needs ${key}, which is not set`,
        fix: `Set ${key} in .env.local, or unset LLM_${slot.toUpperCase()}_MODEL to use the claude CLI default.`,
      });
    }
  }

  // --- Claude CLI -----------------------------------------------------------
  const cliSlots = slots.filter((slot) => slot.provider === "claude-cli").map((slot) => slot.slot);
  if (cliSlots.length === 0) {
    add({ id: "claude-cli", label: "Claude Code CLI", status: "skip", detail: "no model slot uses claude-cli" });
  } else {
    const cli = await deps.checkClaudeCli();
    const usedBy = `used by: ${cliSlots.join(", ")}`;
    if (!cli.installed) {
      add({
        id: "claude-cli",
        label: "Claude Code CLI",
        status: "fail",
        detail: `${cli.error ?? "not installed"} (${usedBy})`,
        fix: "Install Claude Code (https://claude.com/claude-code) or set CLAUDE_BIN to the `claude` path, then run `claude` once to log in.",
      });
    } else if (!cli.loggedIn) {
      add({
        id: "claude-cli",
        label: "Claude Code CLI",
        status: "fail",
        detail: `${cli.version ?? "installed"}, not logged in (${usedBy})`,
        fix: "Run `claude` in a terminal and log in with your Claude subscription, then re-run doctor.",
      });
    } else if (cli.authMethod !== "claude.ai") {
      add({
        id: "claude-cli",
        label: "Claude Code CLI",
        status: "warn",
        detail: `${cli.version ?? "installed"}, logged in via ${cli.authMethod ?? "unknown"} (not a claude.ai subscription login, so calls may be billed to an API account)`,
        fix: "To use a subscription, run `claude` then `/login` with your Claude account.",
      });
    } else {
      add({
        id: "claude-cli",
        label: "Claude Code CLI",
        status: "ok",
        detail: `${cli.version ?? "installed"}, logged in (${cli.subscriptionType ?? "subscription"}) (${usedBy})`,
      });
    }
  }

  // --- Local configuration files ---------------------------------------------
  add(
    deps.localConfigDirExists
      ? { id: "config-files", label: "Config files", status: "ok", detail: "operator/local/ exists" }
      : {
          id: "config-files",
          label: "Config files",
          status: "warn",
          detail: "operator/local/ does not exist: this install has not been set up",
          fix: "Ask your coding agent to run the peregrine-setup skill, or copy operator/examples/ to operator/local/ and edit.",
        },
  );

  // --- Optional integrations (env only) ----------------------------------------
  if (deps.env.THEIRSTACK_API_KEY) {
    add({ id: "theirstack", label: "TheirStack", status: "ok", detail: "THEIRSTACK_API_KEY set" });
  } else {
    add({ id: "theirstack", label: "TheirStack", status: "skip", detail: "not configured (optional paid feed)" });
  }

  // --- Database ---------------------------------------------------------------
  let dbOk = false;
  if (!deps.env.DATABASE_URL || deps.envErrors.length > 0) {
    add({
      id: "db",
      label: "Database",
      status: "skip",
      detail: deps.env.DATABASE_URL ? "skipped until the settings above are fixed" : "DATABASE_URL is not set",
    });
  } else {
    try {
      await deps.dbPing();
      dbOk = true;
      add({ id: "db", label: "Database", status: "ok", detail: "reachable" });
    } catch (error) {
      add({
        id: "db",
        label: "Database",
        status: "fail",
        detail: `unreachable: ${errorText(error)}`,
        fix: "Start Postgres (e.g. `brew services start postgresql@16`) and check DATABASE_URL in .env.local.",
      });
    }
  }

  let configState: ConfigState | null = null;
  if (dbOk) {
    try {
      const migrations = await deps.migrations();
      if (migrations.applied === null || migrations.applied < migrations.expected) {
        add({
          id: "migrations",
          label: "Migrations",
          status: "fail",
          detail: `${migrations.applied ?? 0} of ${migrations.expected} applied`,
          fix: "Run `npm run db:migrate`.",
        });
      } else {
        add({ id: "migrations", label: "Migrations", status: "ok", detail: `${migrations.applied} of ${migrations.expected} applied` });
      }
    } catch (error) {
      add({ id: "migrations", label: "Migrations", status: "fail", detail: errorText(error), fix: "Run `npm run db:migrate`." });
    }

    try {
      configState = await deps.configState();
    } catch (error) {
      add({
        id: "settings",
        label: "Settings",
        status: "fail",
        detail: `could not read settings: ${errorText(error)}`,
        fix: "Run `npm run db:migrate` and `npm run db:seed-settings`.",
      });
    }
  }

  if (configState) {
    const c = configState;
    add(
      c.filterPolicySeeded
        ? { id: "settings", label: "Settings", status: "ok", detail: "seeded" }
        : { id: "settings", label: "Settings", status: "fail", detail: "not seeded", fix: "Run `npm run db:seed-settings`." },
    );

    if (!c.profile.present) {
      add({
        id: "profile",
        label: "Candidate profile",
        status: "fail",
        detail: "not in the database: nothing will be scored",
        fix: "Write operator/local/operator-profile.md, then `npm run config:push`.",
      });
    } else if (!c.profile.ready) {
      add({ id: "profile", label: "Candidate profile", status: "fail", detail: "still a TODO stub", fix: "Fill the profile and `npm run config:push`." });
    } else if (c.profile.example) {
      add({
        id: "profile",
        label: "Candidate profile",
        status: "warn",
        detail: "the fictional example is in use: scores describe an invented person",
        fix: "Write the real profile in operator/local/operator-profile.md and `npm run config:push`.",
      });
    } else {
      add({ id: "profile", label: "Candidate profile", status: "ok", detail: "present" });
    }

    if (c.titleIncludeCount === 0) {
      add({
        id: "targeting",
        label: "Targeting",
        status: "fail",
        detail: "no titles configured: no posting can pass the title filter",
        fix: "Write operator/local/targeting.json (title.include) and `npm run config:push`.",
      });
    } else if (c.targetingIsExample) {
      add({
        id: "targeting",
        label: "Targeting",
        status: "warn",
        detail: `the fictional example's targeting is in use (${c.titleIncludeCount} title terms)`,
        fix: "Write operator/local/targeting.json for the real search and `npm run config:push`.",
      });
    } else {
      add({ id: "targeting", label: "Targeting", status: "ok", detail: `${c.titleIncludeCount} title terms` });
    }

    add({
      id: "tracks",
      label: "Tracks",
      status: c.tracks.enabled > 0 ? "ok" : "fail",
      detail: c.tracks.isDefault
        ? "the single default track (fine; tracks are optional)"
        : `${c.tracks.enabled} of ${c.tracks.count} enabled`,
    });

    add(
      c.activeCompanies > 0
        ? { id: "watchlist", label: "Watchlist", status: "ok", detail: `${c.activeCompanies} active companies` }
        : {
            id: "watchlist",
            label: "Watchlist",
            status: "warn",
            detail: "no active companies: only feeds are searched",
            fix: "Import a CSV: `npm run seed:watchlist -- fixtures/starter-watchlist.csv` (or your own).",
          },
    );

    const enabledFeeds = c.feedSources.filter((feed) => feed.enabled);
    if (c.feedSources.length === 0) {
      add({ id: "feeds", label: "Feeds", status: "warn", detail: "no feed sources seeded", fix: "Run `npm run seed:feeds`." });
    } else {
      add({
        id: "feeds",
        label: "Feeds",
        status: "ok",
        detail: `${enabledFeeds.length} of ${c.feedSources.length} enabled${enabledFeeds.length ? ` (${enabledFeeds.map((feed) => feed.displayName).join(", ")})` : ""}`,
      });
    }
    const theirStackRows = c.feedSources.filter((feed) => feed.kind === "theirstack");
    if (deps.env.THEIRSTACK_API_KEY && theirStackRows.length > 0 && !theirStackRows.some((feed) => feed.enabled)) {
      add({
        id: "theirstack-feeds",
        label: "TheirStack feeds",
        status: "warn",
        detail: "the key is set but every TheirStack source is disabled",
        fix: "Enable them with `npm run feeds -- enable theirstack` (check the credit budget first: `npm run feeds -- list`).",
      });
    }

    // Slack.
    const bot = Boolean(deps.env.SLACK_BOT_TOKEN && c.slackAlertChannel);
    if (deps.env.SLACK_WEBHOOK_URL || bot) {
      add({ id: "slack", label: "Slack", status: "ok", detail: bot ? "bot token + alert channel" : "incoming webhook" });
    } else if (deps.env.SLACK_BOT_TOKEN) {
      add({
        id: "slack",
        label: "Slack",
        status: "warn",
        detail: "SLACK_BOT_TOKEN set but no alert channel saved",
        fix: "Save the channel id in the dashboard under Settings, or use SLACK_WEBHOOK_URL instead.",
      });
    } else {
      add({
        id: "slack",
        label: "Slack",
        status: "warn",
        detail: "not configured: matches are only visible in the dashboard",
        fix: "Create an incoming webhook and set SLACK_WEBHOOK_URL (the peregrine-setup skill walks through it).",
      });
    }

    const s = c.pollSchedule;
    add({
      id: "schedule",
      label: "Poll schedule",
      status: "ok",
      detail: s.businessHoursOnly
        ? `${s.startHour}:00-${s.endHour}:00 ${s.timezone}${s.weekends ? ", weekends too" : ", weekdays"}; window ${c.pollWindowOpen ? "open" : "closed"} now`
        : `around the clock (${s.timezone})`,
    });

    try {
      const poll = await deps.lastPoll();
      if (!poll) {
        add({ id: "last-poll", label: "Last poll", status: "warn", detail: "no poll has run yet", fix: "Run `npm run poll:once -- --dry-run`, then start the service." });
      } else if (!poll.finishedAt) {
        add({ id: "last-poll", label: "Last poll", status: "ok", detail: `running since ${ago(poll.startedAt, deps.now)}` });
      } else {
        const stale = c.pollWindowOpen && minutesAgo(poll.finishedAt, deps.now) > 60;
        add({
          id: "last-poll",
          label: "Last poll",
          status: stale || poll.errors > 0 ? "warn" : "ok",
          detail: `finished ${ago(poll.finishedAt, deps.now)}: ${poll.companiesPolled} companies, ${poll.jobsNew} new jobs, ${poll.errors} errors`,
          ...(stale ? { fix: "The poll window is open but nothing ran in the last hour: is the service running?" } : {}),
        });
      }
    } catch (error) {
      add({ id: "last-poll", label: "Last poll", status: "warn", detail: errorText(error) });
    }
  }

  // --- Local service --------------------------------------------------------
  try {
    const service = await deps.serviceState();
    const where = `http://localhost:${service.port}`;
    if (service.httpUp) {
      add({
        id: "service",
        label: "Local service",
        status: "ok",
        detail: `dashboard answering at ${where}${service.installed ? ` (${service.manager} service)` : " (not installed as a service)"}`,
      });
    } else {
      add({
        id: "service",
        label: "Local service",
        status: "warn",
        detail: service.installed
          ? `${service.manager} service installed${service.running ? " and running" : " but not running"}, dashboard not answering at ${where}`
          : `not running (nothing answering at ${where})`,
        fix: service.installed
          ? service.manager === "launchd"
            ? "Check ~/Library/Logs/peregrine.err.log."
            : "Check `journalctl --user -u peregrine -n 50`."
          : "Run `npm run local` in a terminal, or install the service with `npm run service:install`.",
      });
    }
  } catch (error) {
    add({ id: "service", label: "Local service", status: "warn", detail: errorText(error) });
  }

  // --- Slack test ------------------------------------------------------------
  if (deps.slackTest) {
    try {
      const result = await deps.slackTest();
      add(
        result.ok
          ? { id: "slack-test", label: "Slack test message", status: "ok", detail: `sent via ${result.mode}` }
          : {
              id: "slack-test",
              label: "Slack test message",
              status: "fail",
              detail: `not sent (${result.mode}): ${result.error ?? "unknown error"}`,
              fix: "Check the webhook URL (it starts with https://hooks.slack.com/services/) or the bot token and channel.",
            },
      );
    } catch (error) {
      add({ id: "slack-test", label: "Slack test message", status: "fail", detail: errorText(error) });
    }
  }

  const failures = checks.filter((check) => check.status === "fail").length;
  const warnings = checks.filter((check) => check.status === "warn").length;
  return { ok: failures === 0, failures, warnings, checks };
}

const MARKS: Record<CheckStatus, string> = { ok: "  ok", warn: "WARN", fail: "FAIL", skip: "  --" };

export function formatDoctorReport(report: DoctorReport): string {
  const lines = report.checks.map((check) => {
    const head = `${MARKS[check.status]}  ${check.label.padEnd(22)} ${check.detail}`;
    return check.fix && check.status !== "ok" ? `${head}\n${" ".repeat(28)}-> ${check.fix}` : head;
  });
  lines.push("");
  lines.push(
    report.ok
      ? `Ready${report.warnings ? ` (${report.warnings} warning${report.warnings === 1 ? "" : "s"})` : ""}.`
      : `${report.failures} blocking problem${report.failures === 1 ? "" : "s"}. Fix the FAIL lines above and run \`npm run doctor\` again.`,
  );
  return lines.join("\n");
}
