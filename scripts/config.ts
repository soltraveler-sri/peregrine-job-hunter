import { config } from "dotenv";
config({ path: [".env.local", ".env"], quiet: true });

/**
 * Configuration files <-> database.
 *
 *   npm run config:validate [-- --allow-example] [--json]
 *   npm run config:push     [-- --allow-example] [--only profile,targeting] [--dry-run] [--force] [--json]
 *   npm run config:pull     [-- --only tracks] [--out <dir>] [--dry-run] [--force] [--json]
 *
 * Files are read from operator/local/ (the user's own, gitignored). With
 * --allow-example a missing local file falls back to the fictional example
 * in operator/examples/. validate never touches the database. push validates
 * everything first and writes nothing if any file is invalid or a database
 * copy was edited elsewhere since the last sync (override with --force).
 * pull refuses to overwrite a local file with unpushed edits (use --out to
 * pull into another directory, or --force).
 *
 * Files: operator-profile.md, scoring-directives.md, tracks.json,
 * gate-policy.json, targeting.json, blocklist.json.
 */

import { hasFlag, parseArgs, stringOption } from "@/cli/args";
import {
  formatPullReport,
  formatPushReport,
  formatValidateReport,
  parseOnly,
  pullConfig,
  pushConfig,
  validateConfig,
} from "@/cli/config-sync";

const USAGE = "usage: tsx scripts/config.ts validate|push|pull [--allow-example] [--only a,b] [--dry-run] [--force] [--out <dir>] [--json]";

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2), ["allow-example", "dry-run", "force", "json"]);
  const command = args.positionals[0];
  const json = hasFlag(args, "json");
  const only = parseOnly(stringOption(args, "only"));
  const allowExample = hasFlag(args, "allow-example");
  const print = (report: unknown, text: string) => console.log(json ? JSON.stringify(report, null, 2) : text);

  if (command === "validate") {
    const report = validateConfig({ allowExample, only });
    print(report, formatValidateReport(report));
    return report.ok ? 0 : 1;
  }

  if (command === "push" || command === "pull") {
    if (!process.env.DATABASE_URL) {
      console.error(
        "DATABASE_URL is not set. Add it to .env.local (see .env.example), or run `npm run doctor` for the full checklist.",
      );
      return 1;
    }
    const { liveConfigStore } = await import("@/cli/config-store");
    const store = liveConfigStore();
    if (command === "push") {
      const report = await pushConfig(store, {
        allowExample,
        only,
        force: hasFlag(args, "force"),
        dryRun: hasFlag(args, "dry-run"),
      });
      print(report, formatPushReport(report));
      return report.ok ? 0 : 1;
    }
    const report = await pullConfig(store, {
      only,
      force: hasFlag(args, "force"),
      dryRun: hasFlag(args, "dry-run"),
      outDir: stringOption(args, "out"),
    });
    print(report, formatPullReport(report));
    return report.ok ? 0 : 1;
  }

  console.error(USAGE);
  return 2;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(/ECONNREFUSED|ENOTFOUND|connect/i.test(message) ? `database unreachable: ${message}\nRun \`npm run doctor\`.` : message);
    process.exit(1);
  });
