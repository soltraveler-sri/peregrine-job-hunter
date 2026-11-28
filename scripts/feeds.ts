import { config } from "dotenv";
config({ path: [".env.local", ".env"], quiet: true });

/**
 * List and adjust the feed sources (aggregated job boards polled beside the
 * watchlist). The dashboard's Ops page edits the same rows.
 *
 *   npm run feeds -- list [--json]
 *   npm run feeds -- enable <name|kind|id>      e.g. enable theirstack (both TheirStack rows)
 *   npm run feeds -- disable <name|kind|id>
 *   npm run feeds -- set <name|kind|id> [--interval <minutes>] [--credit-budget <n>]
 *
 * For a paid feed, `list` shows the worst-case credits per month under the
 * current poll schedule. TheirStack bills one credit per posting returned.
 */

import { hasFlag, intOption, parseArgs } from "@/cli/args";
import { monthlyCreditCeiling } from "@/cli/feeds";

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2), ["json"]);
  const [command, target] = args.positionals;
  if (!command || !["list", "enable", "disable", "set"].includes(command)) {
    console.error("usage: npm run feeds -- list | enable <feed> | disable <feed> | set <feed> --interval N --credit-budget N");
    return 2;
  }
  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL is not set. Run `npm run doctor`.");
    return 1;
  }
  const { eq } = await import("drizzle-orm");
  const { getDb } = await import("@/db/client");
  const { feedSources } = await import("@/db/schema");
  const { getPollSchedule } = await import("@/core/settings");
  const db = getDb();
  const rows = await db.select().from(feedSources).orderBy(feedSources.displayName);
  const schedule = await getPollSchedule();

  if (command === "list") {
    const view = rows.map((row) => ({
      id: row.id,
      name: row.displayName,
      kind: row.kind,
      enabled: row.enabled,
      intervalMinutes: row.intervalMinutes,
      creditBudget: row.query.creditBudget ?? null,
      monthlyCreditCeiling:
        row.kind === "theirstack" && row.enabled
          ? monthlyCreditCeiling({ creditBudget: row.query.creditBudget ?? 0, intervalMinutes: row.intervalMinutes, schedule })
          : null,
      lastSuccessAt: row.lastSuccessAt?.toISOString() ?? null,
      consecutiveFailures: row.consecutiveFailures,
      managed: Boolean(row.query.managed),
    }));
    if (hasFlag(args, "json")) {
      console.log(JSON.stringify(view, null, 2));
    } else if (view.length === 0) {
      console.log("No feed sources yet. Run `npm run seed:feeds`.");
    } else {
      for (const feed of view) {
        console.log(
          `${feed.enabled ? "on " : "off"}  ${feed.name.padEnd(26)} ${feed.kind.padEnd(16)} every ${feed.intervalMinutes} min` +
            (feed.creditBudget !== null ? `, ${feed.creditBudget} credits/cycle` : "") +
            (feed.monthlyCreditCeiling !== null ? ` (up to ~${feed.monthlyCreditCeiling} credits/month)` : "") +
            (feed.consecutiveFailures ? `, ${feed.consecutiveFailures} failures in a row` : ""),
        );
      }
    }
    return 0;
  }

  const needle = (target ?? "").trim().toLowerCase();
  const matched = rows.filter((row) => row.id === needle || row.displayName.toLowerCase() === needle || row.kind === needle);
  if (!needle || matched.length === 0) {
    console.error(`no feed matches "${target ?? ""}". Known: ${rows.map((row) => row.displayName).join(", ")}`);
    return 1;
  }

  if (command === "enable" || command === "disable") {
    const enabled = command === "enable";
    if (enabled && matched.some((row) => row.kind === "theirstack") && !process.env.THEIRSTACK_API_KEY) {
      console.error("THEIRSTACK_API_KEY is not set in .env.local; TheirStack cannot be enabled without it.");
      return 1;
    }
    for (const row of matched) {
      await db.update(feedSources).set({ enabled }).where(eq(feedSources.id, row.id));
      console.log(`${row.displayName}: ${enabled ? "enabled" : "disabled"}`);
    }
    return 0;
  }

  const interval = intOption(args, "interval", { min: 10, max: 7 * 24 * 60 });
  const creditBudget = intOption(args, "credit-budget", { min: 1, max: 500 });
  if (interval === undefined && creditBudget === undefined) {
    console.error("set needs --interval <minutes> and/or --credit-budget <n>");
    return 2;
  }
  for (const row of matched) {
    if (creditBudget !== undefined && row.kind !== "theirstack") {
      console.error(`${row.displayName}: --credit-budget applies only to TheirStack feeds; skipped`);
      continue;
    }
    await db
      .update(feedSources)
      .set({
        ...(interval !== undefined ? { intervalMinutes: interval } : {}),
        ...(creditBudget !== undefined ? { query: { ...row.query, creditBudget } } : {}),
      })
      .where(eq(feedSources.id, row.id));
    console.log(`${row.displayName}: updated`);
  }
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
