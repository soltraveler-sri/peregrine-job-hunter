import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DEFAULT_COMPANY_BLOCKLIST } from "@/core/identity";
import { OPERATOR_EXAMPLES_DIR, OPERATOR_LOCAL_DIR, SHIPPED_PAYLOAD_SHA256, type PayloadKey } from "@/core/payload-guard";
import { parseGatePolicyFile } from "@/core/scoring-gates";
import { formatBlocklistFile, formatTargetingFile, parseBlocklistFile, parseTargetingFile } from "@/core/targeting-file";
import { DEFAULT_TRACKS, parseTracksFile, type Tracks } from "@/core/tracks";
import { DEFAULT_FILTER_POLICY, filterPolicySchema, type FilterPolicy } from "@/core/types";
import type { CompanyBlocklist } from "@/core/identity";
import type { GatePolicyOverrides } from "@/core/scoring-gates";

/**
 * The file side of `npm run config:validate | config:push | config:pull`.
 *
 * The user's configuration lives in `operator/local/` (gitignored) and is
 * pushed into the database, which the app reads at runtime. The dashboard can
 * edit the same settings, so the two can drift apart. A sync record (the
 * `configSync` setting) remembers, per file, the hash of the value the file
 * and the database last agreed on. With it:
 *
 *  - push overwrites a database value only when it is absent, a seeded
 *    default or shipped example, identical to the file, or unchanged since
 *    the last sync. Anything else was edited elsewhere (normally the
 *    dashboard) and needs `--force`.
 *  - pull overwrites a local file only when it is missing or unchanged since
 *    the last sync. A file with edits that were never pushed needs `--force`
 *    (or `--out <dir>` to pull somewhere else and merge by hand).
 *
 * The database side is behind the `ConfigStore` interface so this module is
 * testable without a database; `config-store.ts` is the live implementation.
 */

export const CONFIG_FILE_KEYS = ["profile", "directives", "tracks", "gate-policy", "targeting", "blocklist"] as const;
export type ConfigFileKey = (typeof CONFIG_FILE_KEYS)[number];

export interface ConfigFileSpec {
  key: ConfigFileKey;
  fileName: string;
  kind: "markdown" | "json";
  /** Required files must exist (locally, or as an example with --allow-example). */
  required: boolean;
  /** What the file controls, for messages. */
  summary: string;
  /** Validate the file text into the value the database stores. Throws on any problem. */
  parse(text: string): unknown;
  /** The value as file text, for a pull. */
  format(value: unknown): string;
  /** Values a push may replace without --force because nobody chose them: seeded defaults. */
  defaultValues: unknown[];
  /** For the two prose payloads: their key in the shipped-example registry. */
  payloadKey?: PayloadKey;
}

function profileText(text: string): string {
  if (!text.trim()) throw new Error("operator-profile.md is empty");
  if (/^\s*TODO\s*$/m.test(text) || /STATUS:\s*TODO/i.test(text)) {
    throw new Error("operator-profile.md is still a TODO stub: write the candidate's profile first");
  }
  return text;
}

function jsonText(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export const CONFIG_FILES: readonly ConfigFileSpec[] = [
  {
    key: "profile",
    fileName: "operator-profile.md",
    kind: "markdown",
    required: true,
    summary: "the candidate profile the scorer reads",
    parse: profileText,
    format: (value) => String(value),
    defaultValues: [],
    payloadKey: "operatorProfile",
  },
  {
    key: "directives",
    fileName: "scoring-directives.md",
    kind: "markdown",
    required: false,
    summary: "optional calibration of the fit score",
    parse: (text) => text,
    format: (value) => String(value),
    defaultValues: [""],
    payloadKey: "scoringDirectives",
  },
  {
    key: "tracks",
    fileName: "tracks.json",
    kind: "json",
    required: false,
    summary: "the job types (tracks) and their priorities",
    parse: parseTracksFile,
    format: (value) => jsonText({ tracks: value as Tracks }),
    defaultValues: [DEFAULT_TRACKS],
  },
  {
    key: "gate-policy",
    fileName: "gate-policy.json",
    kind: "json",
    required: false,
    summary: "what each finding costs, the pay floor and global dealbreakers",
    parse: parseGatePolicyFile,
    format: (value) => jsonText(value as GatePolicyOverrides),
    defaultValues: [{}],
  },
  {
    key: "targeting",
    fileName: "targeting.json",
    kind: "json",
    required: true,
    summary: "titles, exclusions, location, employment types and alert thresholds",
    parse: (text) => parseTargetingFile(text),
    format: (value) => formatTargetingFile(value as FilterPolicy),
    defaultValues: [filterPolicySchema.parse(DEFAULT_FILTER_POLICY)],
  },
  {
    key: "blocklist",
    fileName: "blocklist.json",
    kind: "json",
    required: false,
    summary: "employers dropped before any model call",
    parse: (text) => parseBlocklistFile(text),
    format: (value) => formatBlocklistFile(value as CompanyBlocklist),
    defaultValues: [DEFAULT_COMPANY_BLOCKLIST],
  },
];

export function configFileSpec(key: ConfigFileKey): ConfigFileSpec {
  return CONFIG_FILES.find((spec) => spec.key === key)!;
}

/** Parse `--only profile,targeting`. Throws on an unknown key. */
export function parseOnly(raw: string | undefined): ConfigFileKey[] {
  if (!raw) return [...CONFIG_FILE_KEYS];
  const keys = raw
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  for (const key of keys) {
    if (!(CONFIG_FILE_KEYS as readonly string[]).includes(key)) {
      throw new Error(`unknown config file "${key}" (expected: ${CONFIG_FILE_KEYS.join(", ")})`);
    }
  }
  return keys as ConfigFileKey[];
}

// ---------------------------------------------------------------------------
// Hashing
// ---------------------------------------------------------------------------

/** JSON with object keys sorted at every depth (Postgres jsonb does not keep key order). */
export function stableStringify(value: unknown): string {
  const normalize = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(normalize);
    if (input && typeof input === "object") {
      return Object.fromEntries(
        Object.keys(input as Record<string, unknown>)
          .sort()
          .map((key) => [key, normalize((input as Record<string, unknown>)[key])]),
      );
    }
    return input;
  };
  const plain = value === undefined ? null : JSON.parse(JSON.stringify(value));
  return JSON.stringify(normalize(plain));
}

/** The hash a file value and a database value are compared by. */
export function valueHash(spec: ConfigFileSpec, value: unknown): string {
  const text = spec.kind === "markdown" ? String(value) : stableStringify(value);
  return createHash("sha256").update(text, "utf8").digest("hex");
}

// ---------------------------------------------------------------------------
// Loading files
// ---------------------------------------------------------------------------

export interface LoadedConfigFile {
  spec: ConfigFileSpec;
  /** Relative path read, or null when no file was found. */
  path: string | null;
  source: "local" | "example" | null;
  status: "ok" | "missing" | "invalid";
  value?: unknown;
  error?: string;
  warnings: string[];
}

export interface LoadOptions {
  cwd?: string;
  /** Fall back to `operator/examples/<file>` when the local file is missing. */
  allowExample?: boolean;
  only?: readonly ConfigFileKey[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Whether text looks like the shipped fictional example rather than the user's own. */
export function looksLikeExample(spec: ConfigFileSpec, text: string): boolean {
  if (/FICTIONAL EXAMPLE/i.test(text)) return true;
  if (spec.payloadKey) {
    const hash = createHash("sha256").update(text, "utf8").digest("hex");
    return SHIPPED_PAYLOAD_SHA256[spec.payloadKey].includes(hash);
  }
  return false;
}

export function loadConfigFiles(options: LoadOptions = {}): LoadedConfigFile[] {
  const cwd = options.cwd ?? process.cwd();
  const only = options.only ?? CONFIG_FILE_KEYS;
  return CONFIG_FILES.filter((spec) => only.includes(spec.key)).map((spec) => {
    const local = `${OPERATOR_LOCAL_DIR}/${spec.fileName}`;
    const example = `${OPERATOR_EXAMPLES_DIR}/${spec.fileName}`;
    let path: string | null = null;
    let source: LoadedConfigFile["source"] = null;
    if (existsSync(join(cwd, local))) {
      path = local;
      source = "local";
    } else if (options.allowExample && existsSync(join(cwd, example))) {
      path = example;
      source = "example";
    }
    const loaded: LoadedConfigFile = { spec, path, source, status: "missing", warnings: [] };
    if (!path) {
      if (spec.required) {
        loaded.error = options.allowExample
          ? `${spec.fileName} not found in ${OPERATOR_LOCAL_DIR}/ or ${OPERATOR_EXAMPLES_DIR}/`
          : `${local} is missing (${spec.summary}). Create it, or pass --allow-example to use the fictional example.`;
      }
      return loaded;
    }
    const text = readFileSync(join(cwd, path), "utf8");
    try {
      loaded.value = spec.parse(text);
      loaded.status = "ok";
    } catch (error) {
      loaded.status = "invalid";
      loaded.error = errorMessage(error);
      return loaded;
    }
    if (source === "example") {
      loaded.warnings.push(`using the fictional example ${path}; replace it with ${local}`);
    } else if (looksLikeExample(spec, text)) {
      loaded.warnings.push(`${path} still contains the fictional example; rewrite it for the real candidate`);
    }
    return loaded;
  });
}

export interface ValidateReport {
  ok: boolean;
  files: Array<{
    file: string;
    path: string | null;
    source: LoadedConfigFile["source"];
    status: LoadedConfigFile["status"];
    error?: string;
    warnings: string[];
  }>;
}

/** Validate the files. Never touches the database. */
export function validateConfig(options: LoadOptions = {}): ValidateReport {
  const loaded = loadConfigFiles(options);
  return {
    ok: loaded.every((file) => !file.error),
    files: loaded.map((file) => ({
      file: file.spec.fileName,
      path: file.path,
      source: file.source,
      status: file.status,
      ...(file.error ? { error: file.error } : {}),
      warnings: file.warnings,
    })),
  };
}

// ---------------------------------------------------------------------------
// The database side
// ---------------------------------------------------------------------------

export interface SyncRecord {
  files: Partial<Record<ConfigFileKey, { sha256: string; at: string }>>;
}

export interface ConfigStore {
  /** The stored value in the same form `spec.parse` returns, or null when unset. */
  read(key: ConfigFileKey): Promise<unknown | null>;
  /** Write a validated value. Returns notes on what else the write did. */
  write(key: ConfigFileKey, value: unknown): Promise<string[]>;
  readSyncRecord(): Promise<SyncRecord>;
  writeSyncRecord(record: SyncRecord): Promise<void>;
}

export type PushAction = "write" | "unchanged" | "skipped" | "refused" | "invalid";

export interface PushFileResult {
  file: string;
  path: string | null;
  action: PushAction;
  /** Why this action, in a sentence. */
  reason: string;
  notes: string[];
  warnings: string[];
}

export interface PushReport {
  ok: boolean;
  dryRun: boolean;
  files: PushFileResult[];
}

export interface PushOptions extends LoadOptions {
  force?: boolean;
  dryRun?: boolean;
  now?: Date;
}

function isReplaceable(spec: ConfigFileSpec, dbValue: unknown, record: SyncRecord): string | null {
  const dbHash = valueHash(spec, dbValue);
  if (record.files[spec.key]?.sha256 === dbHash) return "the database copy is unchanged since the last sync";
  if (spec.defaultValues.some((value) => valueHash(spec, value) === dbHash)) return "the database holds the seeded default";
  if (spec.payloadKey && SHIPPED_PAYLOAD_SHA256[spec.payloadKey].includes(dbHash)) {
    return "the database holds the shipped example";
  }
  return null;
}

/**
 * Push the files into the database. Every file is validated and every
 * decision made before anything is written: one invalid file or one refused
 * overwrite means nothing is written.
 */
export async function pushConfig(store: ConfigStore, options: PushOptions = {}): Promise<PushReport> {
  const loaded = loadConfigFiles(options);
  const record = await store.readSyncRecord();
  const results: PushFileResult[] = [];
  const planned: Array<{ file: LoadedConfigFile; result: PushFileResult }> = [];

  for (const file of loaded) {
    const base = { file: file.spec.fileName, path: file.path, notes: [] as string[], warnings: file.warnings };
    if (file.status === "missing") {
      results.push({
        ...base,
        action: file.error ? "invalid" : "skipped",
        reason: file.error ?? "no file; the database value is left as it is",
      });
      continue;
    }
    if (file.status === "invalid") {
      results.push({ ...base, action: "invalid", reason: file.error ?? "invalid" });
      continue;
    }
    const dbValue = await store.read(file.spec.key);
    const fileHash = valueHash(file.spec, file.value);
    let result: PushFileResult;
    if (dbValue !== null && valueHash(file.spec, dbValue) === fileHash) {
      result = { ...base, action: "unchanged", reason: "the database already matches the file" };
    } else if (dbValue === null) {
      result = { ...base, action: "write", reason: "not yet in the database" };
    } else {
      const replaceable = isReplaceable(file.spec, dbValue, record);
      if (replaceable) {
        result = { ...base, action: "write", reason: replaceable };
      } else if (options.force) {
        result = {
          ...base,
          action: "write",
          reason: "--force: overwriting a database copy that was edited elsewhere (probably the dashboard)",
        };
      } else {
        result = {
          ...base,
          action: "refused",
          reason:
            "the database copy was changed since the last sync (probably in the dashboard). " +
            "See it with `npm run config:pull -- --out <dir>`, merge it into the file, then push with --force.",
        };
      }
    }
    results.push(result);
    planned.push({ file, result });
  }

  const blocked = results.some((result) => result.action === "invalid" || result.action === "refused");
  const dryRun = Boolean(options.dryRun);
  if (!blocked && !dryRun) {
    const at = (options.now ?? new Date()).toISOString();
    const next: SyncRecord = { files: { ...record.files } };
    for (const { file, result } of planned) {
      if (result.action === "write") result.notes.push(...(await store.write(file.spec.key, file.value)));
      next.files[file.spec.key] = { sha256: valueHash(file.spec, file.value), at };
    }
    await store.writeSyncRecord(next);
  }
  return { ok: !blocked, dryRun, files: results };
}

export type PullAction = "write" | "unchanged" | "skipped" | "refused";

export interface PullFileResult {
  file: string;
  path: string;
  action: PullAction;
  reason: string;
}

export interface PullReport {
  ok: boolean;
  dryRun: boolean;
  outDir: string;
  files: PullFileResult[];
}

export interface PullOptions {
  cwd?: string;
  only?: readonly ConfigFileKey[];
  force?: boolean;
  dryRun?: boolean;
  /** Write into this directory instead of operator/local (no sync record is changed). */
  outDir?: string;
  now?: Date;
}

/** Write the database values back to files. */
export async function pullConfig(store: ConfigStore, options: PullOptions = {}): Promise<PullReport> {
  const cwd = options.cwd ?? process.cwd();
  const only = options.only ?? CONFIG_FILE_KEYS;
  const toLocal = !options.outDir;
  const outDir = options.outDir ?? OPERATOR_LOCAL_DIR;
  const record = await store.readSyncRecord();
  const results: PullFileResult[] = [];
  const writes: Array<{ spec: ConfigFileSpec; target: string; text: string; hash: string }> = [];

  for (const spec of CONFIG_FILES.filter((candidate) => only.includes(candidate.key))) {
    const target = join(outDir, spec.fileName);
    const dbValue = await store.read(spec.key);
    if (dbValue === null) {
      results.push({ file: spec.fileName, path: target, action: "skipped", reason: "not set in the database" });
      continue;
    }
    const dbHash = valueHash(spec, dbValue);
    const absolute = resolve(cwd, target);
    if (toLocal && existsSync(absolute)) {
      let localHash: string | null = null;
      try {
        localHash = valueHash(spec, spec.parse(readFileSync(absolute, "utf8")));
      } catch {
        localHash = null;
      }
      if (localHash === dbHash) {
        results.push({ file: spec.fileName, path: target, action: "unchanged", reason: "the file already matches the database" });
        continue;
      }
      const unpushed = localHash === null || record.files[spec.key]?.sha256 !== localHash;
      if (unpushed && !options.force) {
        results.push({
          file: spec.fileName,
          path: target,
          action: "refused",
          reason:
            localHash === null
              ? "the local file is invalid; pulling would replace it. Fix it, use --out <dir>, or pass --force."
              : "the local file has changes that were never pushed. Use --out <dir> to compare, or --force to overwrite.",
        });
        continue;
      }
    }
    results.push({ file: spec.fileName, path: target, action: "write", reason: "written from the database" });
    writes.push({ spec, target: absolute, text: spec.format(dbValue), hash: dbHash });
  }

  const blocked = results.some((result) => result.action === "refused");
  const dryRun = Boolean(options.dryRun);
  if (!blocked && !dryRun && writes.length > 0) {
    const at = (options.now ?? new Date()).toISOString();
    const next: SyncRecord = { files: { ...record.files } };
    for (const write of writes) {
      mkdirSync(dirname(write.target), { recursive: true });
      writeFileSync(write.target, write.text, "utf8");
      if (toLocal) next.files[write.spec.key] = { sha256: write.hash, at };
    }
    if (toLocal) await store.writeSyncRecord(next);
  }
  return { ok: !blocked, dryRun, outDir, files: results };
}

// ---------------------------------------------------------------------------
// Text output
// ---------------------------------------------------------------------------

export function formatValidateReport(report: ValidateReport): string {
  const lines = report.files.map((file) => {
    const mark = file.error ? "FAIL" : file.status === "missing" ? "  --" : "  ok";
    const where = file.path ?? "(no file)";
    const head = `${mark}  ${file.file.padEnd(22)} ${where}`;
    const extra = [
      ...(file.error ? file.error.split("\n").map((line) => `        ${line}`) : []),
      ...file.warnings.map((warning) => `        warning: ${warning}`),
    ];
    return [head, ...extra].join("\n");
  });
  lines.push(report.ok ? "\nConfiguration is valid." : "\nConfiguration has errors (the database was not touched).");
  return lines.join("\n");
}

export function formatPushReport(report: PushReport): string {
  const lines = report.files.map((file) => {
    const head = `${file.action.toUpperCase().padEnd(9)} ${file.file.padEnd(22)} ${file.reason}`;
    const extra = [...file.notes.map((note) => `          ${note}`), ...file.warnings.map((w) => `          warning: ${w}`)];
    return [head, ...extra].join("\n");
  });
  if (!report.ok) lines.push("\nNothing was written. Fix the files above, then push again.");
  else if (report.dryRun) lines.push("\nDry run: nothing was written.");
  else lines.push("\nPushed. Changes apply from the next poll.");
  return lines.join("\n");
}

export function formatPullReport(report: PullReport): string {
  const lines = report.files.map((file) => `${file.action.toUpperCase().padEnd(9)} ${file.path.padEnd(40)} ${file.reason}`);
  if (!report.ok) lines.push("\nNothing was written.");
  else if (report.dryRun) lines.push("\nDry run: nothing was written.");
  return lines.join("\n");
}
