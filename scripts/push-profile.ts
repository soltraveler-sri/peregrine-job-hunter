import { config } from "dotenv";
config({ path: [".env.local", ".env"] });

import { readFileSync } from "node:fs";

/**
 * Push /operator/operator-profile.md into the DB-backed settings store
 * (key `operatorProfile`). The repo file is the seed; runtime reads only
 * the DB, and the PR-6 dashboard editor becomes the primary way to refine
 * it. Re-running this OVERWRITES the DB copy with the file — don't run it
 * after you've started editing in the dashboard unless that's what you
 * want.
 */
async function main() {
  const { assertProfileReady } = await import("@/llm/profile");
  const { getOperatorProfile, setOperatorProfile } = await import("@/core/settings");

  // The dashboard Settings editor is the canonical profile surface. Once a
  // DB profile exists, overwriting it from the repo file is destructive —
  // demand an explicit --force.
  const existing = await getOperatorProfile();
  const force = process.argv.includes("--force");
  if (existing && !force) {
    console.error(
      "A profile already exists in the database (edited via the dashboard).\n" +
        "Re-seeding from the repo file would OVERWRITE those edits.\n" +
        "If that is really what you want: npm run profile:push -- --force",
    );
    process.exit(1);
  }

  const markdown = readFileSync("operator/operator-profile.md", "utf8");
  assertProfileReady(markdown);
  await setOperatorProfile(markdown);

  console.log("Operator profile pushed to settings.");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
