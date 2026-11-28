import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * Operator configuration files and the payload divergence guard.
 *
 * The user's real configuration lives in `operator/local/` (gitignored); the
 * repo ships fictional examples in `operator/examples/`. Every reader
 * resolves a file the same way: the local copy when it exists, else the
 * example.
 *
 * The two prose payloads (the candidate profile and the scoring directives)
 * are also editable in the dashboard, so a push from a file can overwrite
 * dashboard edits. The guard tells the two apart: a database copy that is
 * byte-identical to a text the repo shipped was never edited by hand and is
 * safe to replace; one that matches no shipped text is reported as diverged.
 *
 * Each shipped example carries a version marker, and its hash is registered
 * below. A test fails when an example file's hash is missing.
 */

export const OPERATOR_LOCAL_DIR = "operator/local";
export const OPERATOR_EXAMPLES_DIR = "operator/examples";

/** The configuration files a user maintains. */
export const OPERATOR_FILES = [
  "operator-profile.md",
  "scoring-directives.md",
  "tracks.json",
  "gate-policy.json",
] as const;

/**
 * Where a configuration file is read from: `operator/local/<file>` when it
 * exists, else `operator/examples/<file>`. Paths are relative to `cwd`.
 */
export function resolveOperatorFile(fileName: string, cwd = process.cwd()): string {
  const local = `${OPERATOR_LOCAL_DIR}/${fileName}`;
  return existsSync(join(cwd, local)) ? local : `${OPERATOR_EXAMPLES_DIR}/${fileName}`;
}

export type PayloadKey = "operatorProfile" | "scoringDirectives";

export const PAYLOAD_FILE_NAMES: Record<PayloadKey, string> = {
  operatorProfile: "operator-profile.md",
  scoringDirectives: "scoring-directives.md",
};

/** The user's own payloads. */
export const PAYLOAD_FILES: Record<PayloadKey, string> = {
  operatorProfile: `${OPERATOR_LOCAL_DIR}/${PAYLOAD_FILE_NAMES.operatorProfile}`,
  scoringDirectives: `${OPERATOR_LOCAL_DIR}/${PAYLOAD_FILE_NAMES.scoringDirectives}`,
};

/** The fictional, format-only examples the repo ships. */
export const EXAMPLE_PAYLOAD_FILES: Record<PayloadKey, string> = {
  operatorProfile: `${OPERATOR_EXAMPLES_DIR}/${PAYLOAD_FILE_NAMES.operatorProfile}`,
  scoringDirectives: `${OPERATOR_EXAMPLES_DIR}/${PAYLOAD_FILE_NAMES.scoringDirectives}`,
};

/** The version marker each shipped example carries. Bump it when the example changes. */
export const PAYLOAD_MARKERS: Record<PayloadKey, string> = {
  operatorProfile: "<!-- PEREGRINE-PAYLOAD-VERSION: operator-profile example-v1 -->",
  scoringDirectives: "<!-- PEREGRINE-PAYLOAD-VERSION: scoring-directives example-v1 -->",
};

/** The prefix every payload marker starts with. */
export const PAYLOAD_MARKER_PREFIX = "<!-- PEREGRINE-PAYLOAD-VERSION:";

export interface ShippedPayload {
  sha256: string;
  /** The marker label the text carries ("operator-profile example-v1"). */
  marker: string;
}

/**
 * Every example text the repo has shipped, newest first. Append only: a
 * database may hold any of them, and only a registered hash lets a later push
 * replace it without a divergence warning.
 */
export const SHIPPED_PAYLOADS: Record<PayloadKey, readonly ShippedPayload[]> = {
  operatorProfile: [
    { sha256: "8a5c2121b1e334e102166a160e290cd01c4453adacda8b3b36e22550b2c068f2", marker: "operator-profile example-v1" },
  ],
  scoringDirectives: [
    { sha256: "5678831f9f22d90f54bdec04082c893803a9b5d748b00b7f1c84a30256edc468", marker: "scoring-directives example-v1" },
  ],
};

/** The hashes alone, which is all `payloadDecision` needs. */
export const SHIPPED_PAYLOAD_SHA256: Record<PayloadKey, string[]> = {
  operatorProfile: SHIPPED_PAYLOADS.operatorProfile.map((entry) => entry.sha256),
  scoringDirectives: SHIPPED_PAYLOADS.scoringDirectives.map((entry) => entry.sha256),
};

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export type PayloadDecision =
  /** Absent or empty in the DB: the push writes it. */
  | "missing"
  /** Identical to the file being pushed, or an edit on top of its marker. */
  | "current"
  /** An unedited shipped example: safe to replace. */
  | "replace"
  /** Edited in the dashboard: a push overwrites those edits. */
  | "diverged";

export function payloadDecision(
  key: PayloadKey,
  dbCopy: string | null | undefined,
  currentText: string,
): PayloadDecision {
  if (!dbCopy || !dbCopy.trim()) return "missing";
  const dbHash = sha256(dbCopy);
  if (dbHash === sha256(currentText)) return "current";
  if (SHIPPED_PAYLOAD_SHA256[key].includes(dbHash)) return "replace";
  if (dbCopy.includes(PAYLOAD_MARKERS[key]) && currentText.includes(PAYLOAD_MARKERS[key])) return "current";
  return "diverged";
}

/**
 * The file a push script reads: `--file <path>` when given, else the local
 * copy, else the fictional example.
 */
export function resolvePayloadPath(key: PayloadKey, argv: string[] = process.argv, cwd = process.cwd()): string {
  const flag = argv.indexOf("--file");
  if (flag !== -1 && argv[flag + 1]) return argv[flag + 1];
  return resolveOperatorFile(PAYLOAD_FILE_NAMES[key], cwd);
}
