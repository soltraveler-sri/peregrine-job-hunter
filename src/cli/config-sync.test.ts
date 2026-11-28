import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  configFileSpec,
  parseOnly,
  pullConfig,
  pushConfig,
  stableStringify,
  validateConfig,
  valueHash,
  type ConfigFileKey,
  type ConfigStore,
  type SyncRecord,
} from "./config-sync";
import { DEFAULT_TRACKS } from "@/core/tracks";

const REPO = process.cwd();
let cwd: string;

function memoryStore(initial: Partial<Record<ConfigFileKey, unknown>> = {}): ConfigStore & {
  values: Partial<Record<ConfigFileKey, unknown>>;
  record: SyncRecord;
  writes: ConfigFileKey[];
} {
  const store = {
    values: { ...initial },
    record: { files: {} } as SyncRecord,
    writes: [] as ConfigFileKey[],
    async read(key: ConfigFileKey) {
      return store.values[key] ?? null;
    },
    async write(key: ConfigFileKey, value: unknown) {
      store.values[key] = JSON.parse(JSON.stringify(value));
      store.writes.push(key);
      return [];
    },
    async readSyncRecord() {
      return store.record;
    },
    async writeSyncRecord(record: SyncRecord) {
      store.record = record;
    },
  };
  return store;
}

function localFile(name: string, text?: string): string {
  const path = join(cwd, "operator/local", name);
  if (text !== undefined) writeFileSync(path, text);
  return path;
}

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "peregrine-config-"));
  cpSync(join(REPO, "operator/examples"), join(cwd, "operator/examples"), { recursive: true });
  mkdirSync(join(cwd, "operator/local"), { recursive: true });
});

afterEach(() => rmSync(cwd, { recursive: true, force: true }));

describe("validateConfig", () => {
  it("accepts every shipped example with --allow-example, warning that they are examples", () => {
    const report = validateConfig({ cwd, allowExample: true });
    expect(report.ok).toBe(true);
    expect(report.files).toHaveLength(6);
    for (const file of report.files) {
      expect(file.source).toBe("example");
      expect(file.warnings.join(" ")).toMatch(/fictional example/);
    }
  });

  it("requires the profile and targeting locally without --allow-example", () => {
    const report = validateConfig({ cwd });
    expect(report.ok).toBe(false);
    const failing = report.files.filter((file) => file.error).map((file) => file.file);
    expect(failing).toEqual(["operator-profile.md", "targeting.json"]);
    expect(report.files.find((file) => file.file === "tracks.json")?.status).toBe("missing");
  });

  it("reports the parser's message for an invalid file", () => {
    cpSync(join(cwd, "operator/examples/operator-profile.md"), localFile("operator-profile.md"));
    cpSync(join(cwd, "operator/examples/targeting.json"), localFile("targeting.json"));
    localFile("tracks.json", JSON.stringify({ tracks: [{ id: "Bad Id", name: "x", description: "y", priority: 12 }] }));
    const report = validateConfig({ cwd });
    expect(report.ok).toBe(false);
    const tracks = report.files.find((file) => file.file === "tracks.json")!;
    expect(tracks.status).toBe("invalid");
    expect(tracks.error).toMatch(/tracks\.json is invalid/);
    expect(tracks.error).toMatch(/priority/);
  });

  it("rejects a TODO-stubbed profile", () => {
    localFile("operator-profile.md", "# Profile\n\nTODO\n");
    cpSync(join(cwd, "operator/examples/targeting.json"), localFile("targeting.json"));
    const report = validateConfig({ cwd });
    expect(report.files[0].error).toMatch(/TODO stub/);
  });

  it("does not warn about a rewritten local file", () => {
    localFile("operator-profile.md", "# Candidate\n\nA real person's profile.\n");
    const report = validateConfig({ cwd, only: ["profile"] });
    expect(report.ok).toBe(true);
    expect(report.files[0].warnings).toEqual([]);
  });
});

describe("parseOnly", () => {
  it("parses a list and rejects unknown names", () => {
    expect(parseOnly("profile, targeting")).toEqual(["profile", "targeting"]);
    expect(parseOnly(undefined)).toHaveLength(6);
    expect(() => parseOnly("profiles")).toThrow(/unknown config file "profiles"/);
  });
});

describe("stableStringify", () => {
  it("ignores key order, as Postgres jsonb does", () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: [3, { f: 1, e: 2 }] } })).toBe(stableStringify({ a: { c: [3, { e: 2, f: 1 }], d: 2 }, b: 1 }));
  });
});

describe("pushConfig", () => {
  beforeEach(() => {
    for (const name of ["operator-profile.md", "targeting.json", "tracks.json"]) {
      cpSync(join(cwd, "operator/examples", name), localFile(name));
    }
  });

  it("writes values that are absent or seeded defaults, and records the sync", async () => {
    const store = memoryStore({ tracks: DEFAULT_TRACKS });
    const report = await pushConfig(store, { cwd });
    expect(report.ok).toBe(true);
    expect(store.writes.sort()).toEqual(["profile", "targeting", "tracks"]);
    expect(Object.keys(store.record.files).sort()).toEqual(["profile", "targeting", "tracks"]);
    const again = await pushConfig(store, { cwd });
    expect(again.files.filter((file) => file.path).every((file) => file.action === "unchanged")).toBe(true);
  });

  it("refuses to overwrite a value edited elsewhere, and writes nothing at all", async () => {
    const store = memoryStore();
    await pushConfig(store, { cwd });
    store.writes = [];
    const tracks = store.values.tracks as Array<Record<string, unknown>>;
    store.values.tracks = [{ ...tracks[0], priority: 3 }];
    localFile("operator-profile.md", "# Candidate\n\nEdited locally.\n");

    const report = await pushConfig(store, { cwd });
    expect(report.ok).toBe(false);
    expect(report.files.find((file) => file.file === "tracks.json")?.action).toBe("refused");
    expect(store.writes).toEqual([]);

    const forced = await pushConfig(store, { cwd, force: true });
    expect(forced.ok).toBe(true);
    expect(store.writes.sort()).toEqual(["profile", "tracks"]);
  });

  it("overwrites a value unchanged since the last sync without --force", async () => {
    const store = memoryStore();
    await pushConfig(store, { cwd });
    store.writes = [];
    localFile("operator-profile.md", "# Candidate\n\nSecond draft.\n");
    const report = await pushConfig(store, { cwd });
    expect(report.ok).toBe(true);
    expect(store.writes).toEqual(["profile"]);
  });

  it("writes nothing when any file is invalid", async () => {
    const store = memoryStore();
    localFile("targeting.json", "{ not json");
    const report = await pushConfig(store, { cwd });
    expect(report.ok).toBe(false);
    expect(report.files.find((file) => file.file === "targeting.json")?.action).toBe("invalid");
    expect(store.writes).toEqual([]);
  });

  it("does not write on a dry run", async () => {
    const store = memoryStore();
    const report = await pushConfig(store, { cwd, dryRun: true });
    expect(report.ok).toBe(true);
    expect(report.files.find((file) => file.file === "operator-profile.md")?.action).toBe("write");
    expect(store.writes).toEqual([]);
    expect(store.record.files).toEqual({});
  });

  it("leaves the database alone for an optional file that does not exist", async () => {
    const store = memoryStore({ "gate-policy": { payFloor: { annualUsd: 1, belowFloorCap: 4 } } });
    const report = await pushConfig(store, { cwd });
    expect(report.files.find((file) => file.file === "gate-policy.json")?.action).toBe("skipped");
    expect(store.writes).not.toContain("gate-policy");
  });
});

describe("pullConfig", () => {
  it("writes a missing file and refuses to clobber unpushed local edits", async () => {
    const spec = configFileSpec("tracks");
    const dbTracks = spec.parse(readFileSync(join(cwd, "operator/examples/tracks.json"), "utf8"));
    const store = memoryStore({ tracks: dbTracks });

    const first = await pullConfig(store, { cwd, only: ["tracks"] });
    expect(first.files[0].action).toBe("write");
    const written = readFileSync(localFile("tracks.json"), "utf8");
    expect(valueHash(spec, spec.parse(written))).toBe(valueHash(spec, dbTracks));

    // A local edit that was never pushed, then a dashboard edit.
    localFile("tracks.json", written.replace('"priority": 1', '"priority": 2'));
    store.values.tracks = [{ ...(dbTracks as Array<Record<string, unknown>>)[0], priority: 4 }];
    const refused = await pullConfig(store, { cwd, only: ["tracks"] });
    expect(refused.ok).toBe(false);
    expect(refused.files[0].action).toBe("refused");
    expect(readFileSync(localFile("tracks.json"), "utf8")).toContain('"priority": 2');

    const elsewhere = join(cwd, "pulled");
    const out = await pullConfig(store, { cwd, only: ["tracks"], outDir: elsewhere });
    expect(out.ok).toBe(true);
    expect(readFileSync(join(elsewhere, "tracks.json"), "utf8")).toContain('"priority": 4');
  });

  it("skips values the database does not hold", async () => {
    const report = await pullConfig(memoryStore(), { cwd, only: ["gate-policy"] });
    expect(report.files[0].action).toBe("skipped");
  });
});
