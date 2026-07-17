import { config } from "dotenv";
config({ path: [".env.local", ".env"] });

import { readFileSync } from "node:fs";

/**
 * Push /operator/scoring-directives.md into the DB-backed scoringDirectives
 * setting. Runtime reads only the DB. Existing rows require explicit --force
 * so dashboard edits are never overwritten accidentally.
 */
async function main() {
  const { readSetting, scoringDirectivesSchema, setScoringDirectives, SETTING_KEYS } =
    await import("@/core/settings");

  const existing = await readSetting(SETTING_KEYS.scoringDirectives, scoringDirectivesSchema);
  const force = process.argv.includes("--force");
  if (existing !== null && !force) {
    console.error(
      "Scoring directives already exist in the database.\n" +
        "Re-seeding from the repo file would overwrite dashboard edits.\n" +
        "If that is intentional: npm run scoring-directives:push -- --force",
    );
    process.exit(1);
  }

  const markdown = readFileSync("operator/scoring-directives.md", "utf8");
  await setScoringDirectives(markdown);
  console.log("Scoring directives pushed to settings.");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
