import { config } from "dotenv";
config({ path: [".env.local", ".env"] });

/**
 * Seed the default feed sources (DESIGN-V2 §5, idempotent). Currently one
 * TheirStack row, enabled only if THEIRSTACK_API_KEY is present — otherwise it
 * exists (visible in ops, disabled) but is never polled, so this is safe to
 * run against the shared DB with no key and no cost.
 */
async function main() {
  const {
    seedTheirStackFeedSource,
    seedTheirStackWatchlistFeedSource,
    seedHiringCafeFeedSource,
    seedJobicyFeedSource,
  } = await import("@/core/feeds");
  const { getEnv } = await import("@/env");

  const jb = await seedJobicyFeedSource();
  console.log(
    jb.seeded
      ? "seeded jobicy feed source (enabled=true — free public API, polls live)"
      : "jobicy feed source already present (left unchanged)",
  );

  const ts = await seedTheirStackFeedSource();
  const keyed = Boolean(getEnv().THEIRSTACK_API_KEY);
  console.log(
    ts.seeded
      ? `seeded theirstack feed source (enabled=${keyed}${keyed ? "" : " — no API key, will not poll"})`
      : "theirstack feed source already present (left unchanged)",
  );

  const tsw = await seedTheirStackWatchlistFeedSource();
  console.log(
    tsw.seeded
      ? `seeded theirstack WATCHLIST-target feed source (enabled=${keyed}; onsite included, company list live)`
      : "theirstack watchlist-target feed source already present (left unchanged)",
  );

  const hc = await seedHiringCafeFeedSource();
  console.log(
    hc.seeded
      ? "seeded hiringcafe feed source (enabled=false — unofficial + gated, operator enables consciously)"
      : "hiringcafe feed source already present (left unchanged)",
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
