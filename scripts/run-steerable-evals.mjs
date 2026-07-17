/**
 * Portable Steerable fixture runner.
 *
 * Set STEERABLE_PROTOCOL_DIR to a reference checkout path. When unset it uses
 * ~/.cache/steerable-protocol-ref; a leading `~` in the env value is expanded
 * against the current user's home directory.
 */
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

function expandHome(value) {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value;
}

const protocolDir = path.resolve(
  expandHome(process.env.STEERABLE_PROTOCOL_DIR ?? "~/.cache/steerable-protocol-ref"),
);
const runner = path.join(protocolDir, "evals/run-fixtures.mjs");
const root = process.cwd();

process.argv = [
  process.argv[0],
  runner,
  `--adapter=${path.join(root, "src/steerable/eval-adapter.ts")}`,
  `--fixtures=${path.join(root, "evals/steerable")}`,
];
await import(pathToFileURL(runner).href);
