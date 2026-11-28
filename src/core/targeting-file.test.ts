import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const store = new Map<string, unknown>();
const sync = vi.fn(async () => ({ updated: ["TheirStack"] }));

vi.mock("./settings", () => ({
  SETTING_KEYS: { filterPolicy: "filterPolicy", companyBlocklist: "companyBlocklist" },
  readSetting: async (key: string) => store.get(key) ?? null,
  writeSetting: async (key: string, _schema: unknown, value: unknown) => void store.set(key, value),
  deleteSetting: async (key: string) => void store.delete(key),
  setCompanyBlocklist: async (value: unknown) => void store.set("companyBlocklist", value),
}));
vi.mock("./feeds", () => ({ syncFeedQueriesFromPolicy: sync }));
vi.mock("@/db/client", () => ({ getDb: () => ({}) }));

import {
  applyBlocklist,
  applyTargeting,
  ConfigFileError,
  formatBlocklistFile,
  formatTargetingFile,
  parseBlocklistFile,
  parseTargetingFile,
} from "./targeting-file";
import { DEFAULT_COMPANY_BLOCKLIST } from "./identity";
import { DEFAULT_FILTER_POLICY } from "./types";
import { WIDE_NET_REPORT_LAST_KEY, WIDE_NET_REPORT_STARTED_KEY } from "@/notify/wide-net-report";

const exampleTargeting = readFileSync("operator/examples/targeting.json", "utf8");
const exampleBlocklist = readFileSync("operator/examples/blocklist.json", "utf8");

beforeEach(() => {
  store.clear();
  sync.mockClear();
});

describe("parseTargetingFile", () => {
  it("accepts the committed example, which is the fictional data-science persona", () => {
    const policy = parseTargetingFile(exampleTargeting);
    expect(policy.title.include).toContain("machine learning engineer");
    expect(policy.location.countryCodes).toEqual(["US"]);
    expect(policy.employmentTypes).toEqual(["full_time", "contract"]);
    expect(policy.sourcing.excludeLeadership).toBe(true);
    expect(policy.sourcing.industryDenyIds).toEqual([]);
    expect(exampleTargeting).toContain("FICTIONAL EXAMPLE");
  });

  it("round-trips through formatTargetingFile", () => {
    const policy = parseTargetingFile(exampleTargeting);
    expect(parseTargetingFile(formatTargetingFile(policy))).toEqual(policy);
  });

  it("reports every problem with its path", () => {
    const bad = JSON.parse(exampleTargeting);
    bad.title.hardExlude = ["typo"];
    bad.routing.instantMin = 11;
    bad.extra = true;
    try {
      parseTargetingFile(JSON.stringify(bad));
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigFileError);
      const message = (error as Error).message;
      expect(message).toContain("title.hardExlude: unknown key");
      expect(message).toContain("extra: unknown key");
      expect(message).toContain("routing.instantMin");
    }
  });

  it("rejects cross-field mistakes and broken JSON", () => {
    const bad = JSON.parse(exampleTargeting);
    bad.title.wideNetTerms = ["not included"];
    bad.routing.digestMin = 9;
    expect(() => parseTargetingFile(JSON.stringify(bad))).toThrow(/wideNetTerms.*must also be in title.include/);
    expect(() => parseTargetingFile(JSON.stringify(bad))).toThrow(/digestMin must not exceed/);
    expect(() => parseTargetingFile("{ not json")).toThrow(/not valid JSON/);
  });

  it("rejects a Remote Rocketship page on another host", () => {
    const bad = JSON.parse(exampleTargeting);
    bad.sourcing.remoteRocketshipPages = ["https://evil.example/jobs/"];
    expect(() => parseTargetingFile(JSON.stringify(bad))).toThrow(/sourcing.remoteRocketshipPages.0/);
  });
});

describe("parseBlocklistFile", () => {
  it("accepts the committed example and round-trips", () => {
    const blocklist = parseBlocklistFile(exampleBlocklist);
    expect(blocklist.names).toContain("upwork");
    expect(parseBlocklistFile(formatBlocklistFile(blocklist))).toEqual(blocklist);
    expect(parseBlocklistFile(formatBlocklistFile(DEFAULT_COMPANY_BLOCKLIST))).toEqual(DEFAULT_COMPANY_BLOCKLIST);
  });

  it("rejects an invalid pattern and unknown keys", () => {
    expect(() => parseBlocklistFile(JSON.stringify({ names: [], domains: [], patterns: [{ pattern: "(", reason: "x" }] }))).toThrow(
      /patterns.0.pattern: not a valid regular expression/,
    );
    expect(() => parseBlocklistFile(JSON.stringify({ names: [], domain: [] }))).toThrow(/domain: unknown key/);
  });
});

describe("applyTargeting", () => {
  it("writes the policy, syncs the managed feeds, and starts the trial report when trial terms change", async () => {
    const policy = parseTargetingFile(exampleTargeting);
    const now = new Date("2026-11-20T12:00:00Z");
    store.set(WIDE_NET_REPORT_LAST_KEY, "2026-11-01T00:00:00Z");
    const first = await applyTargeting(policy, now);
    expect(first).toEqual({ policyChanged: true, feedsUpdated: ["TheirStack"], trialReportStarted: true });
    expect(store.get("filterPolicy")).toEqual(policy);
    expect(store.get(WIDE_NET_REPORT_STARTED_KEY)).toBe(now.toISOString());
    expect(store.has(WIDE_NET_REPORT_LAST_KEY)).toBe(false);
    expect(sync).toHaveBeenCalledWith(policy);

    const second = await applyTargeting(policy, new Date("2026-11-21T12:00:00Z"));
    expect(second.policyChanged).toBe(false);
    expect(second.trialReportStarted).toBe(false);
    expect(store.get(WIDE_NET_REPORT_STARTED_KEY)).toBe(now.toISOString());
  });

  it("does not start a trial report without trial terms", async () => {
    const result = await applyTargeting(DEFAULT_FILTER_POLICY);
    expect(result.trialReportStarted).toBe(false);
    expect(store.has(WIDE_NET_REPORT_STARTED_KEY)).toBe(false);
  });
});

describe("applyBlocklist", () => {
  it("replaces the stored blocklist and is idempotent", async () => {
    const blocklist = parseBlocklistFile(exampleBlocklist);
    expect(await applyBlocklist(blocklist)).toEqual({ changed: true });
    expect(store.get("companyBlocklist")).toEqual(blocklist);
    expect(await applyBlocklist(blocklist)).toEqual({ changed: false });
  });
});
