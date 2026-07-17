import { config } from "dotenv";
config({ path: [".env.local", ".env"] });

/**
 * One-time baseline grounding (DESIGN-V2 §5.6).
 *
 * The freshness gate (added alongside this script) keeps stale postings out of
 * the funnel going FORWARD. But the database already holds postings ingested
 * before the gate existed — most importantly the months-old back-catalogs that
 * flooded in the first time each company was polled. Those rows can still be
 * picked up by the enrichment/classification backfill (spending finite caps)
 * and they clutter the inbox as if fresh.
 *
 * This script marks those already-ingested, still-un-surfaced, provably-old
 * postings as `stale`. It is a PURE DATABASE PASS — no polling, no LLM calls,
 * no Slack. It is safe and conservative:
 *   - only status='new' rows  → never touches applied/dismissed/archived/alerted
 *   - only route IS NULL rows → never touches anything already sent to Slack
 *   - only filterOutcome IS NULL or 'passed' → leaves title/type/location
 *     rejections labelled as they are (they already can't alert or be backfilled)
 *   - only rows whose effective posting time (postedAt ?? firstSeenAt) is older
 *     than the ingest-age ceiling from the freshness policy in Settings
 * It is idempotent: re-running marks nothing new (already-stale rows are
 * excluded). Run it once (or a couple of times) and you are done.
 *
 * Usage:
 *   npm run ground:baseline            # dry run — reports what WOULD change
 *   npm run ground:baseline -- --apply # writes filter_outcome='stale'
 */

async function main() {
  const apply = process.argv.includes("--apply");
  const { and, desc, eq, isNull, lt, or, sql } = await import("drizzle-orm");
  const { getDb } = await import("@/db/client");
  const { jobs } = await import("@/db/schema");
  const { getFreshnessPolicy } = await import("@/core/settings");

  const db = getDb();
  const policy = await getFreshnessPolicy();
  const now = new Date();
  const HOUR_MS = 60 * 60 * 1000;
  const cutoff = new Date(now.getTime() - policy.maxIngestAgeHours * HOUR_MS);

  // Effective posting time. For these EXISTING rows firstSeenAt is a real prior
  // timestamp (not a baseline "now"), so coalesce is the right age proxy when a
  // source postedAt is absent.
  const effectiveAt = sql`coalesce(${jobs.postedAt}, ${jobs.firstSeenAt})`;

  const candidate = and(
    eq(jobs.status, "new"),
    isNull(jobs.route),
    or(isNull(jobs.filterOutcome), eq(jobs.filterOutcome, "passed")),
    lt(effectiveAt, cutoff),
  );

  const countWhere = async (extra?: ReturnType<typeof sql> | undefined) => {
    const [row] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(jobs)
      .where(extra ? and(candidate, extra) : candidate);
    return row?.n ?? 0;
  };

  const total = await countWhere();
  const withPosted = await countWhere(sql`${jobs.postedAt} is not null`);
  const passed = await countWhere(eq(jobs.filterOutcome, "passed"));

  console.log("── Baseline grounding (DESIGN-V2 §5.6) ───────────────────────");
  console.log(`mode:                ${apply ? "APPLY (writing)" : "dry run (no writes)"}`);
  console.log(
    `ingest-age ceiling:  ${policy.maxIngestAgeHours}h  → cutoff ${cutoff.toISOString()}`,
  );
  console.log(`now:                 ${now.toISOString()}`);
  console.log("");
  console.log(`candidates to stale:     ${total}`);
  console.log(`  · with source postedAt: ${withPosted}  (aged by real posting date)`);
  console.log(`  · without postedAt:     ${total - withPosted}  (aged by firstSeenAt)`);
  console.log(
    `  · currently 'passed':   ${passed}  (these are the ones that could otherwise alert / be backfilled)`,
  );

  if (total > 0) {
    const sample = await db
      .select({
        title: jobs.title,
        postedAt: jobs.postedAt,
        firstSeenAt: jobs.firstSeenAt,
        filterOutcome: jobs.filterOutcome,
      })
      .from(jobs)
      .where(candidate)
      .orderBy(desc(effectiveAt))
      .limit(10);
    console.log("\nnewest 10 candidates (these are the LEAST stale of the set):");
    for (const r of sample) {
      const eff = (r.postedAt ?? r.firstSeenAt).toISOString();
      const src = r.postedAt ? "posted" : "seen";
      console.log(
        `  · [${src} ${eff}] (${r.filterOutcome ?? "unprocessed"}) ${r.title.slice(0, 70)}`,
      );
    }
  }

  if (!apply) {
    console.log("\nDry run only — no rows changed. Re-run with `-- --apply` to write.");
    return;
  }

  const updated = await db
    .update(jobs)
    .set({ filterOutcome: "stale" })
    .where(candidate)
    .returning({ id: jobs.id });

  console.log(`\n✅ marked ${updated.length} job(s) stale. The pipeline now only spends`);
  console.log("   classifier/enrichment caps on genuinely-new postings going forward.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
