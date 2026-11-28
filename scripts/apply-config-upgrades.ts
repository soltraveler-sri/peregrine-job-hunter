import { config } from "dotenv";
config({ path: [".env.local", ".env"], quiet: true });

/**
 * Apply any pending runtime config upgrades now, instead of waiting for the
 * next poll to do it.
 *
 *   npx tsx scripts/apply-config-upgrades.ts --dry-run
 *   npx tsx scripts/apply-config-upgrades.ts --write
 *
 * The poll already calls `applyPendingConfigUpgrades` on every run, so this is
 * never required. It exists because the poll only runs inside the configured
 * business-hours window, so a deploy that lands at 03:00 sits inert until 09:00
 * with the code and the database a version apart. Running it by hand closes
 * that gap, and it is the same idempotent function either way: whichever fires
 * first records the upgrade and the other becomes a no-op.
 *
 * Order matters. Run this only AFTER the new code is live in production.
 * Writing gates-first payloads to a build with no gate schema would make
 * scoring worse rather than better, which is the one way to get this wrong.
 */

async function main() {
  const write = process.argv.includes("--write");
  const { readSetting } = await import("@/core/settings");
  const { APPLIED_CONFIG_UPGRADES_KEY, CONFIG_UPGRADE_IDS } = await import("@/core/config-upgrades");
  const { z } = await import("zod");

  const applied =
    (await readSetting(APPLIED_CONFIG_UPGRADES_KEY, z.array(z.string()))) ?? [];
  console.log(JSON.stringify({ at: "configUpgrade", alreadyApplied: applied }));

  // Read from the chain itself, so a new upgrade id cannot be left off this list.
  const pending = CONFIG_UPGRADE_IDS.filter((id) => !applied.includes(id));
  if (pending.length === 0) {
    console.log("Every upgrade is already recorded. Nothing to do.");
    return;
  }
  if (!write) {
    console.log(
      `${pending.join(", ")} pending. Re-run with --write to apply, or let the next poll do it.`,
    );
    return;
  }

  const { applyPendingConfigUpgrades } = await import("@/core/config-upgrades");
  const summary = await applyPendingConfigUpgrades();
  console.log(JSON.stringify({ at: "configUpgrade", ...summary }, null, 1));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
