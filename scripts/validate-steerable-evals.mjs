/**
 * Validate Peregrine fixtures against a Steerable reference checkout.
 *
 * Set STEERABLE_PROTOCOL_DIR to override the reference location. The default
 * is ~/.cache/steerable-protocol-ref, and a leading `~` is expanded against
 * the current user's home directory.
 */
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function expandHome(value) {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value;
}

const protocolDir = path.resolve(
  expandHome(process.env.STEERABLE_PROTOCOL_DIR ?? "~/.cache/steerable-protocol-ref"),
);
const fixtureUtilsPath = path.join(protocolDir, "evals/lib/fixture-utils.mjs");
const {
  createValidator,
  findFixtureFiles,
  formatValidationErrors,
  loadFixture,
  validateFixture,
} = await import(pathToFileURL(fixtureUtilsPath).href);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../evals/steerable");
const validator = createValidator(path.join(protocolDir, "evals"));
const files = findFixtureFiles(root, { includeSamples: false });
let failures = 0;

for (const file of files) {
  const relative = path.relative(root, file);
  try {
    const result = validateFixture(validator, loadFixture(file));
    if (!result.ok) {
      failures += 1;
      console.error(`${relative}: schema validation failed`);
      console.error(formatValidationErrors(result.errors));
    } else {
      console.log(`${relative}: ok`);
    }
  } catch (error) {
    failures += 1;
    console.error(`${relative}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

if (files.length === 0 || failures > 0) process.exit(1);
console.log(`${files.length} fixture file(s) validated.`);
