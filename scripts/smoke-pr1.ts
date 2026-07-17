import { config } from "dotenv";
config({ path: [".env.local", ".env"] });

import { readFileSync } from "node:fs";

/**
 * PR-1 smoke loop — real database, end to end:
 *   1. apply migrations (twice — idempotency)
 *   2. seed settings, verify the policy round-trips through Zod
 *   3. ingest starter-watchlist.csv, re-ingest, assert zero new rows
 *   4. invoke /api/health route handler directly, assert db: ok
 * Prints PASS/FAIL per assertion; exits non-zero on any failure.
 */

type Assertion = { name: string; pass: boolean; detail?: string };
const results: Assertion[] = [];

function record(name: string, pass: boolean, detail?: string) {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

async function main() {
  // Match the migrator to the active driver (see src/db/client.ts).
  const usesNeon = (process.env.DATABASE_URL ?? "").includes(".neon.tech");
  const migrate = (
    usesNeon
      ? (await import("drizzle-orm/neon-http/migrator")).migrate
      : (await import("drizzle-orm/node-postgres/migrator")).migrate
  ) as (db: unknown, config: { migrationsFolder: string }) => Promise<void>;
  const { getDb } = await import("@/db/client");
  const { seedDefaultSettings, getFilterPolicy } = await import("@/core/settings");
  const { ingestWatchlistCsv } = await import("@/core/watchlist");
  const { companies } = await import("@/db/schema");
  const { sql } = await import("drizzle-orm");

  const db = getDb();

  // 1. migrations, twice
  try {
    await migrate(db, { migrationsFolder: "src/db/migrations" });
    await migrate(db, { migrationsFolder: "src/db/migrations" });
    record("migrations apply idempotently", true);
  } catch (error) {
    record("migrations apply idempotently", false, String(error));
    throw error;
  }

  // 2. settings seed + round-trip
  try {
    await seedDefaultSettings();
    const policy = await getFilterPolicy();
    const ok = policy.routing.instantMin >= 1 && policy.title.include.length > 0;
    record("settings seeded and Zod round-trip", ok, `instantMin=${policy.routing.instantMin}`);
  } catch (error) {
    record("settings seeded and Zod round-trip", false, String(error));
  }

  // 3. watchlist ingest idempotency
  try {
    const csvText = readFileSync("fixtures/starter-watchlist.csv", "utf8");
    const first = await ingestWatchlistCsv(csvText);
    const second = await ingestWatchlistCsv(csvText);
    const countRows = await db.select({ n: sql<number>`count(*)::int` }).from(companies);
    const ok =
      first.invalid.length === 0 && second.inserted === 0 && second.invalid.length === 0;
    record(
      "watchlist ingest is idempotent",
      ok,
      `run1 inserted=${first.inserted} skipped=${first.skippedExisting}; run2 inserted=${second.inserted}; companies total=${countRows[0].n}`,
    );
  } catch (error) {
    record("watchlist ingest is idempotent", false, String(error));
  }

  // 4. health route handler invoked directly
  try {
    const { GET } = await import("@/app/api/health/route");
    const response = await GET();
    const body = (await response.json()) as { status: string; checks: Record<string, unknown> };
    const ok = response.status === 200 && body.checks.db === "ok" && body.checks.settings === "ok";
    record(
      "/api/health reports db: ok",
      ok,
      `status=${body.status} db=${body.checks.db} settings=${body.checks.settings}`,
    );
  } catch (error) {
    record("/api/health reports db: ok", false, String(error));
  }

  const failed = results.filter((r) => !r.pass);
  console.log("");
  console.log(
    failed.length === 0
      ? `SMOKE PR-1: PASS (${results.length}/${results.length})`
      : `SMOKE PR-1: FAIL (${results.length - failed.length}/${results.length} passed)`,
  );
  if (failed.length > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
