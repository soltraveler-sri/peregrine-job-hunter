import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { intOption, parseArgs, parseDuration } from "./args";
import { cyclesPerDay, monthlyCreditCeiling } from "./feeds";
import { formatPay, htmlToText, parseJobIdArg, parseListFilters, parseStatusTarget } from "./jobs";
import { buildDecision } from "./local-runner";
import { budgetedClassify, budgetedEnrich, newBudget } from "./poll-once";
import { LAUNCHD_LABEL, SYSTEMD_UNIT, localPort } from "./service";
import type { EnrichmentContext } from "@/core/pipeline";

describe("parseArgs", () => {
  it("reads flags, values and positionals", () => {
    const args = parseArgs(["list", "--since", "2d", "--min-score=6", "--json", "--route", "instant,digest"], ["json"]);
    expect(args.positionals).toEqual(["list"]);
    expect(args.options).toEqual({ since: "2d", "min-score": "6", json: true, route: "instant,digest" });
  });

  it("never lets a boolean flag swallow a positional", () => {
    expect(parseArgs(["--yes", "abc"], ["yes"]).positionals).toEqual(["abc"]);
  });

  it("validates integers", () => {
    expect(intOption(parseArgs(["--limit", "5"]), "limit", { min: 1 })).toBe(5);
    expect(() => intOption(parseArgs(["--limit", "x"]), "limit")).toThrow(/whole number/);
    expect(() => intOption(parseArgs(["--limit", "0"]), "limit", { min: 1 })).toThrow(/at least 1/);
  });
});

describe("parseDuration", () => {
  it("parses m/h/d/w and rejects anything else", () => {
    expect(parseDuration("30m")).toBe(1_800_000);
    expect(parseDuration("2d")).toBe(172_800_000);
    expect(parseDuration("1w")).toBe(604_800_000);
    expect(() => parseDuration("2 days")).toThrow(/not a duration/);
    expect(() => parseDuration("0h")).toThrow(/positive/);
  });
});

describe("jobs options", () => {
  const now = new Date("2026-11-25T12:00:00Z");

  it("maps status words to the pipeline status or the funnel stage", () => {
    expect(parseStatusTarget("applied")).toEqual({ field: "status", value: "applied" });
    expect(parseStatusTarget("Dismissed")).toEqual({ field: "status", value: "dismissed" });
    expect(parseStatusTarget("interviewing")).toEqual({ field: "trackStatus", value: "interviewing" });
    expect(parseStatusTarget("untrack")).toEqual({ field: "trackStatus", value: null });
    expect(() => parseStatusTarget("hired")).toThrow(/unknown status "hired"/);
  });

  it("parses list filters and rejects unknown routes", () => {
    const filters = parseListFilters(parseArgs(["--since", "2d", "--min-score", "6", "--route", "instant,digest"]), now);
    expect(filters.since).toEqual(new Date("2026-11-23T12:00:00Z"));
    expect(filters.minScore).toBe(6);
    expect(filters.routes).toEqual(["instant", "digest"]);
    expect(filters.limit).toBe(25);
    expect(parseListFilters(parseArgs(["--since", "last-review"]), now).since).toBe("last-review");
    expect(() => parseListFilters(parseArgs(["--route", "urgent"]), now)).toThrow(/--route "urgent"/);
  });

  it("accepts a uuid or a prefix of six or more hex characters", () => {
    expect(parseJobIdArg("F6002418-E0C3-4844-AD4E-E4387296FA59")).toEqual({ exact: "f6002418-e0c3-4844-ad4e-e4387296fa59" });
    expect(parseJobIdArg("f60024")).toEqual({ prefix: "f60024" });
    expect(() => parseJobIdArg("f600")).toThrow(/not a job id/);
  });

  it("turns description HTML into text and formats pay", () => {
    expect(htmlToText("<p>Hello&nbsp;<b>world</b></p><ul><li>one</li><li>two</li></ul><script>x()</script>")).toBe("Hello world\n\n- one\n- two");
    expect(formatPay({ compMin: 150000, compMax: 190000, compCurrency: "USD", compPeriod: "year" })).toBe("150,000-190,000 USD/year");
    expect(formatPay({ compMin: null, compMax: null, compCurrency: null, compPeriod: null })).toBeNull();
  });
});

describe("poll:once call budgets", () => {
  const ctx = {} as EnrichmentContext;

  it("defers scoring past the bound so the backfill picks the job up later", async () => {
    const enrich = vi.fn(async () => ({ llmCalled: true }));
    const budget = newBudget(2);
    const bounded = budgetedEnrich(enrich, budget);
    await bounded(ctx);
    await bounded(ctx);
    expect(await bounded(ctx)).toEqual({ llmCalled: false, deferred: true });
    expect(enrich).toHaveBeenCalledTimes(2);
    expect(budget).toEqual({ limit: 2, used: 2, refused: 1 });
  });

  it("does not count a call the hook did not make", async () => {
    const budget = newBudget(1);
    const bounded = budgetedEnrich(async () => ({ llmCalled: false }), budget);
    await bounded(ctx);
    expect(budget.used).toBe(0);
  });

  it("answers null from the classifier past the bound, keeping the rules' reading", async () => {
    const classify = vi.fn(async () => ({ workplaceType: "remote", locationEligibility: "eligible", confidence: 0.9 }) as never);
    const bounded = budgetedClassify(classify, newBudget(0));
    expect(await bounded({ title: "t", locations: [], descriptionText: "" })).toBeNull();
    expect(classify).not.toHaveBeenCalled();
  });

  it("is unbounded with a null limit", async () => {
    const enrich = vi.fn(async () => ({ llmCalled: true }));
    const bounded = budgetedEnrich(enrich, newBudget(null));
    for (let i = 0; i < 5; i += 1) await bounded(ctx);
    expect(enrich).toHaveBeenCalledTimes(5);
  });
});

describe("local runner build decision", () => {
  it("builds when there is no build, when sources are newer, or when forced", () => {
    expect(buildDecision({ buildIdMtime: null, newestSourceMtime: 5, force: false }).build).toBe(true);
    expect(buildDecision({ buildIdMtime: 10, newestSourceMtime: 11, force: false }).build).toBe(true);
    expect(buildDecision({ buildIdMtime: 10, newestSourceMtime: 9, force: false }).build).toBe(false);
    expect(buildDecision({ buildIdMtime: 10, newestSourceMtime: 9, force: true }).build).toBe(true);
  });

  it("reads PORT with a 3000 default", () => {
    expect(localPort({})).toBe(3000);
    expect(localPort({ PORT: "3100" })).toBe(3100);
    expect(localPort({ PORT: "nope" })).toBe(3000);
  });
});

describe("feed credit ceiling", () => {
  const weekdays = { businessHoursOnly: true, startHour: 9, endHour: 21, weekends: false };

  it("multiplies the per-cycle budget by cycles in the window and poll days", () => {
    expect(cyclesPerDay(240, weekdays)).toBe(3);
    expect(monthlyCreditCeiling({ creditBudget: 15, intervalMinutes: 240, schedule: weekdays })).toBe(15 * 3 * 22);
    expect(monthlyCreditCeiling({ creditBudget: 10, intervalMinutes: 360, schedule: { ...weekdays, businessHoursOnly: false, weekends: true } })).toBe(10 * 4 * 30);
  });
});

describe("service installers", () => {
  const read = (name: string) => readFileSync(join(process.cwd(), "scripts/service", name), "utf8");

  it("use the label and unit the doctor checks for", () => {
    expect(read("install-macos.sh")).toContain(`LABEL="${LAUNCHD_LABEL}"`);
    expect(read("uninstall-macos.sh")).toContain(`LABEL="${LAUNCHD_LABEL}"`);
    expect(read("install-linux.sh")).toContain(`UNIT="${SYSTEMD_UNIT}"`);
    expect(read("uninstall-linux.sh")).toContain(`UNIT="${SYSTEMD_UNIT}"`);
  });

  it("run the local runner with absolute paths and put the claude CLI on the service PATH", () => {
    const plist = read("com.peregrine.app.plist.template");
    expect(plist).toContain("<string>{{NODE}}</string>");
    expect(plist).toContain("{{REPO}}/scripts/local.ts");
    expect(plist).toContain("{{HOME}}/Library/Logs/peregrine.log");
    expect(read("common.sh")).toMatch(/command -v claude/);
    expect(read("peregrine.service.template")).toContain('ExecStart="{{NODE}}"');
  });
});

describe("setEnvValue", () => {
  it("replaces an existing line, fills a commented placeholder, or appends", async () => {
    const { setEnvValue } = await import("./env-file");
    expect(setEnvValue("A=1\nSLACK_WEBHOOK_URL=\nB=2\n", "SLACK_WEBHOOK_URL", "https://hooks.example/x")).toBe(
      "A=1\nSLACK_WEBHOOK_URL=https://hooks.example/x\nB=2\n",
    );
    expect(setEnvValue("# PORT=3000\n", "PORT", "3100")).toBe("PORT=3100\n");
    expect(setEnvValue("A=1", "CRON_SECRET", "abc")).toBe("A=1\nCRON_SECRET=abc\n");
    expect(setEnvValue("", "X_Y", "has space")).toBe('X_Y="has space"\n');
    expect(() => setEnvValue("", "lower", "v")).toThrow(/not an environment variable name/);
    expect(() => setEnvValue("", "KEY", "a\nb")).toThrow(/line break/);
  });
});
