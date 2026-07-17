import { config } from "dotenv";
config({ path: [".env.local", ".env"] });

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

async function main() {
  // Import after dotenv so getEnv() sees DATABASE_URL.
  const { ingestWatchlistCsv } = await import("@/core/watchlist");

  const csvPath = resolve(process.argv[2] ?? "fixtures/starter-watchlist.csv");
  const csvText = readFileSync(csvPath, "utf8");
  const result = await ingestWatchlistCsv(csvText);

  console.log(`Watchlist ingest from ${csvPath}`);
  console.log(`  inserted:         ${result.inserted}`);
  console.log(`  skipped existing: ${result.skippedExisting}`);
  console.log(`  resolved via ATS: ${result.resolved}`);
  console.log(`  resolve_failed:   ${result.resolveFailed}`);
  if (result.invalid.length > 0) {
    console.log(`  invalid rows:`);
    for (const row of result.invalid) {
      console.log(`    line ${row.line}: ${row.message}`);
    }
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
