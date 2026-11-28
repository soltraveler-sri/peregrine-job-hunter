import { config } from "dotenv";
config({ path: [".env.local", ".env"] });

/**
 * Seed the default feed sources (DESIGN-V2 §5, idempotent) and bring every
 * managed row's targeting up to the current filter policy. Paid sources
 * (TheirStack) start enabled only when THEIRSTACK_API_KEY is present; without
 * it they exist (visible in ops, disabled) but are never polled, so this is
 * safe to run with no key and no cost. Existing rows keep their enabled
 * flag, interval and spend settings.
 */
async function main() {
  const { FEED_SEEDS, seedFeedSources, syncFeedQueriesFromPolicy } = await import("@/core/feeds");
  const { getEnv } = await import("@/env");

  const { seeded } = await seedFeedSources();
  const keyed = Boolean(getEnv().THEIRSTACK_API_KEY);
  for (const seed of FEED_SEEDS) {
    console.log(
      seeded.includes(seed.displayName)
        ? `seeded ${seed.displayName} (${seed.kind})`
        : `${seed.displayName} already present (left unchanged)`,
    );
  }
  if (!keyed) console.log("no THEIRSTACK_API_KEY: TheirStack sources are disabled and will not poll");

  const { updated } = await syncFeedQueriesFromPolicy();
  console.log(updated.length ? `targeting regenerated: ${updated.join(", ")}` : "targeting already current");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
