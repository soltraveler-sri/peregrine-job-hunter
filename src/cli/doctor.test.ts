import { describe, expect, it, vi } from "vitest";
import { formatDoctorReport, nodeVersionOk, runDoctor, type ConfigState, type DoctorDeps } from "./doctor";
import { DEFAULT_LLM_CONFIG, providerForModel } from "@/llm/model-config";

const SECRET = "s3cr3t-value-that-must-never-print";

function healthyConfig(overrides: Partial<ConfigState> = {}): ConfigState {
  return {
    filterPolicySeeded: true,
    profile: { present: true, example: false, ready: true },
    titleIncludeCount: 6,
    targetingIsExample: false,
    tracks: { count: 1, enabled: 1, isDefault: true },
    feedSources: [{ kind: "jobicy", displayName: "Jobicy", enabled: true }],
    activeCompanies: 12,
    slackAlertChannel: null,
    pollSchedule: { businessHoursOnly: true, startHour: 9, endHour: 21, timezone: "Europe/Berlin", weekends: false },
    pollWindowOpen: true,
    ...overrides,
  };
}

function deps(overrides: Partial<DoctorDeps> = {}): DoctorDeps {
  const now = new Date("2026-11-25T12:00:00Z");
  return {
    nodeVersion: "22.11.0",
    env: { DATABASE_URL: true, DASHBOARD_PASSWORD: true, CRON_SECRET: true, SLACK_WEBHOOK_URL: true },
    envErrors: [],
    envFileExists: true,
    localConfigDirExists: true,
    llmConfig: DEFAULT_LLM_CONFIG,
    providerForModel,
    dbPing: vi.fn(async () => {}),
    migrations: vi.fn(async () => ({ applied: 20, expected: 20 })),
    configState: vi.fn(async () => healthyConfig()),
    lastPoll: vi.fn(async () => ({ startedAt: new Date(now.getTime() - 15 * 60_000), finishedAt: new Date(now.getTime() - 14 * 60_000), errors: 0, companiesPolled: 12, jobsNew: 3 })),
    checkClaudeCli: vi.fn(async () => ({
      installed: true,
      version: "2.1.0 (Claude Code)",
      loggedIn: true,
      authMethod: "claude.ai",
      apiProvider: "firstParty",
      subscriptionType: "pro",
      error: null,
    })),
    serviceState: vi.fn(async () => ({ manager: "launchd" as const, installed: true, running: true, httpUp: true, port: 3000 })),
    now,
    ...overrides,
  };
}

const status = (report: Awaited<ReturnType<typeof runDoctor>>, id: string) => report.checks.find((check) => check.id === id)?.status;

describe("runDoctor", () => {
  it("passes a healthy install; the agent slot without an API key is only a warning", async () => {
    const report = await runDoctor(deps());
    expect(report.ok).toBe(true);
    expect(status(report, "model-agent")).toBe("warn");
    expect(status(report, "claude-cli")).toBe("ok");
    expect(status(report, "service")).toBe("ok");
  });

  it("without DATABASE_URL fails the environment and skips every database check", async () => {
    const d = deps({ env: { DASHBOARD_PASSWORD: true, CRON_SECRET: true }, envFileExists: false });
    const report = await runDoctor(d);
    expect(report.ok).toBe(false);
    expect(status(report, "env")).toBe("fail");
    expect(report.checks.find((check) => check.id === "env")?.fix).toMatch(/cp \.env\.example \.env\.local/);
    expect(status(report, "db")).toBe("skip");
    expect(d.dbPing).not.toHaveBeenCalled();
    expect(d.configState).not.toHaveBeenCalled();
  });

  it("reports an unreachable database without printing the connection string", async () => {
    const report = await runDoctor(
      deps({ dbPing: async () => Promise.reject(new Error(`connect ECONNREFUSED postgresql://u:${SECRET}@127.0.0.1:5432/x`)) }),
    );
    expect(status(report, "db")).toBe("fail");
    expect(JSON.stringify(report)).not.toContain(SECRET);
    expect(status(report, "migrations")).toBeUndefined();
  });

  it("fails on pending migrations, a missing profile and empty targeting", async () => {
    const report = await runDoctor(
      deps({
        migrations: async () => ({ applied: 18, expected: 20 }),
        configState: async () => healthyConfig({ profile: { present: false, example: false, ready: false }, titleIncludeCount: 0 }),
      }),
    );
    expect(report.failures).toBe(3);
    expect(status(report, "migrations")).toBe("fail");
    expect(status(report, "profile")).toBe("fail");
    expect(status(report, "targeting")).toBe("fail");
  });

  it("warns, without failing, when the fictional example is in use", async () => {
    const report = await runDoctor(
      deps({ configState: async () => healthyConfig({ profile: { present: true, example: true, ready: true }, targetingIsExample: true }) }),
    );
    expect(report.ok).toBe(true);
    expect(status(report, "profile")).toBe("warn");
    expect(status(report, "targeting")).toBe("warn");
  });

  it("fails when a claude-cli slot cannot run, and warns on a non-subscription login", async () => {
    const loggedOut = await runDoctor(
      deps({ checkClaudeCli: async () => ({ installed: true, version: "2.1.0", loggedIn: false, authMethod: null, apiProvider: null, subscriptionType: null, error: "not logged in" }) }),
    );
    expect(status(loggedOut, "claude-cli")).toBe("fail");
    const apiKeyLogin = await runDoctor(
      deps({ checkClaudeCli: async () => ({ installed: true, version: "2.1.0", loggedIn: true, authMethod: "api_key", apiProvider: null, subscriptionType: null, error: null }) }),
    );
    expect(status(apiKeyLogin, "claude-cli")).toBe("warn");
  });

  it("skips the CLI check when no slot uses it, and fails an API slot without its key", async () => {
    const check = vi.fn();
    const report = await runDoctor(
      deps({
        llmConfig: { ...DEFAULT_LLM_CONFIG, enrichment: { model: "gpt-5.6-terra", effort: "medium" }, classifier: { model: "claude-haiku-5-5", effort: "low" } },
        checkClaudeCli: check,
      }),
    );
    expect(check).not.toHaveBeenCalled();
    expect(status(report, "claude-cli")).toBe("skip");
    expect(status(report, "model-enrichment")).toBe("fail");
    expect(status(report, "model-classifier")).toBe("fail");
  });

  it("warns when the poll window is open but no poll ran for an hour", async () => {
    const now = new Date("2026-11-25T12:00:00Z");
    const report = await runDoctor(
      deps({ lastPoll: async () => ({ startedAt: new Date(now.getTime() - 3 * 3_600_000), finishedAt: new Date(now.getTime() - 3 * 3_600_000), errors: 0, companiesPolled: 4, jobsNew: 0 }) }),
    );
    expect(status(report, "last-poll")).toBe("warn");
  });

  it("flags a TheirStack key whose feeds are all disabled", async () => {
    const report = await runDoctor(
      deps({
        env: { DATABASE_URL: true, DASHBOARD_PASSWORD: true, CRON_SECRET: true, THEIRSTACK_API_KEY: true },
        configState: async () => healthyConfig({ feedSources: [{ kind: "theirstack", displayName: "TheirStack", enabled: false }] }),
      }),
    );
    expect(status(report, "theirstack-feeds")).toBe("warn");
    expect(status(report, "slack")).toBe("warn");
  });

  it("runs the Slack test only when asked, and fails on a refused send", async () => {
    expect(status(await runDoctor(deps()), "slack-test")).toBeUndefined();
    const report = await runDoctor(deps({ slackTest: async () => ({ ok: false, mode: "webhook", error: "invalid_token" }) }));
    expect(status(report, "slack-test")).toBe("fail");
    expect(report.ok).toBe(false);
  });

  it("formats a readable report with next steps on failures", async () => {
    const report = await runDoctor(deps({ nodeVersion: "18.19.0" }));
    const text = formatDoctorReport(report);
    expect(text).toMatch(/FAIL {2}Node\.js/);
    expect(text).toMatch(/-> Install Node\.js 20\.9/);
    expect(text).toMatch(/1 blocking problem\./);
  });
});

describe("nodeVersionOk", () => {
  it("requires 20.9 or newer", () => {
    expect(nodeVersionOk("20.9.0")).toBe(true);
    expect(nodeVersionOk("v22.1.0")).toBe(true);
    expect(nodeVersionOk("20.8.1")).toBe(false);
    expect(nodeVersionOk("18.20.0")).toBe(false);
  });
});
