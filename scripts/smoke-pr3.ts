import { config } from "dotenv";
config({ path: [".env.local", ".env"] });

import { readFileSync } from "node:fs";

/**
 * PR-3 smoke loop — live, against the real database + starter watchlist:
 *   1. /api/poll run 1: companies polled, jobs in the table, poll_runs
 *      written, zero unhandled errors (+ 401 without the secret)
 *   2. run 2 after staged backdating: dedup proof (jobsNew=0 with
 *      jobsSeen>0) and tier-skip proof (20-min-stale tier B not polled)
 *   3. fake company with a garbage slug → 3 runs → consecutiveFailures
 *      increments to 3 (backoff kicks in) while real companies are unharmed
 *   4. /api/health: degraded after backdating poll history, ok after a
 *      fresh successful run
 */

type Assertion = { name: string; pass: boolean; detail?: string };
const results: Assertion[] = [];

function record(name: string, pass: boolean, detail?: string) {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

async function main() {
  const { and, eq, isNull, ne, sql } = await import("drizzle-orm");
  const { getDb } = await import("@/db/client");
  const { companies, jobs, pollRuns } = await import("@/db/schema");
  const { seedDefaultSettings } = await import("@/core/settings");
  const { ingestWatchlistCsv } = await import("@/core/watchlist");
  const { GET: pollRoute } = await import("@/app/api/poll/route");
  const { GET: healthRoute } = await import("@/app/api/health/route");
  const { requireEnv } = await import("@/env");

  const db = getDb();
  const secret = requireEnv("CRON_SECRET");

  const callPoll = async (auth = true) => {
    const request = new Request("http://smoke.local/api/poll", {
      headers: auth ? { authorization: `Bearer ${secret}` } : {},
    });
    const response = await pollRoute(request);
    return { status: response.status, body: await response.json() };
  };
  const callHealth = async () => {
    const response = await healthRoute();
    return { status: response.status, body: await response.json() };
  };

  // -- setup: seeded settings + watchlist; clear stale unfinished runs;
  //    make everything due
  await seedDefaultSettings();
  await ingestWatchlistCsv(readFileSync("fixtures/starter-watchlist.csv", "utf8"), {
    resolve: false,
  });
  await db
    .update(pollRuns)
    .set({ finishedAt: new Date() })
    .where(isNull(pollRuns.finishedAt));
  await db.update(companies).set({ lastPolledAt: null }).where(eq(companies.status, "active"));

  // -- 0. auth
  const unauthorized = await callPoll(false);
  record("poll rejects requests without CRON_SECRET", unauthorized.status === 401);

  // -- 1. run 1
  const run1 = await callPoll();
  const jobCount = await db.select({ n: sql<number>`count(*)::int` }).from(jobs);
  const runRows = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(pollRuns)
    .where(sql`${pollRuns.finishedAt} is not null`);
  record(
    "run 1: companies polled, jobs in table, poll_runs written, zero errors",
    run1.status === 200 &&
      run1.body.companiesPolled >= 6 &&
      jobCount[0].n > 0 &&
      runRows[0].n > 0 &&
      run1.body.errors.length === 0,
    `polled=${run1.body.companiesPolled} due=${run1.body.companiesDue} seen=${run1.body.jobsSeen} new=${run1.body.jobsNew} jobsInDb=${jobCount[0].n} errors=${run1.body.errors?.length}`,
  );

  // -- 2. dedup + tier logic: one A-tier and one B-tier both 20 min stale —
  //    only the A-tier is due
  const [tierA] = await db
    .select()
    .from(companies)
    .where(and(eq(companies.tier, "A"), eq(companies.status, "active")))
    .limit(1);
  const [tierB] = await db
    .select()
    .from(companies)
    .where(and(eq(companies.tier, "B"), eq(companies.status, "active")))
    .limit(1);
  const twentyMinAgo = new Date(Date.now() - 20 * 60_000);
  await db.update(companies).set({ lastPolledAt: twentyMinAgo }).where(eq(companies.id, tierA.id));
  await db.update(companies).set({ lastPolledAt: twentyMinAgo }).where(eq(companies.id, tierB.id));

  const run2 = await callPoll();
  const tierBAfter = await db.select().from(companies).where(eq(companies.id, tierB.id));
  record(
    "run 2: dedup (zero new jobs, jobs seen) + tier skip (stale B not polled)",
    run2.status === 200 &&
      run2.body.companiesDue === 1 &&
      run2.body.companiesPolled === 1 &&
      run2.body.jobsNew === 0 &&
      run2.body.jobsSeen > 0 &&
      tierBAfter[0].lastPolledAt!.getTime() === twentyMinAgo.getTime(),
    `due=${run2.body.companiesDue} polled=${run2.body.companiesPolled} seen=${run2.body.jobsSeen} new=${run2.body.jobsNew} (A=${tierA.name}, B=${tierB.name} untouched)`,
  );

  // -- 3. error isolation: garbage company, 3 polls
  const [fake] = await db
    .insert(companies)
    .values({
      name: "Smoke Fake Co",
      careersUrl: "https://boards.greenhouse.io/smoke-fake-co-does-not-exist",
      atsType: "greenhouse",
      atsSlug: "smoke-fake-co-does-not-exist-xyzq",
      tier: "A",
      status: "active",
    })
    .returning();

  let isolationOk = true;
  let realUnaffected = true;
  for (let i = 1; i <= 3; i += 1) {
    // make the fake company (and the control) due, leave the rest fresh
    await db.update(companies).set({ lastPolledAt: null }).where(eq(companies.id, fake.id));
    await db
      .update(companies)
      .set({ lastPolledAt: new Date(Date.now() - 11 * 60_000) })
      .where(eq(companies.id, tierA.id));
    const run = await callPoll();
    const [fakeRow] = await db.select().from(companies).where(eq(companies.id, fake.id));
    const [controlRow] = await db.select().from(companies).where(eq(companies.id, tierA.id));
    if (fakeRow.consecutiveFailures !== i) isolationOk = false;
    if (controlRow.consecutiveFailures !== 0) realUnaffected = false;
    if (!run.body.errors?.some((e: { companyId: string }) => e.companyId === fake.id)) {
      isolationOk = false;
    }
  }
  const { effectiveIntervalMinutes } = await import("@/core/pipeline");
  const backoffApplied =
    effectiveIntervalMinutes({ tier: "A", consecutiveFailures: 3 }) === 40;
  record(
    "error isolation: fake company fails 3×, counter increments, others clean",
    isolationOk && realUnaffected && backoffApplied,
    `fakeFailures=3 expected, controlFailures=0, backoff interval=${effectiveIntervalMinutes({ tier: "A", consecutiveFailures: 3 })}min`,
  );
  await db.delete(jobs).where(eq(jobs.companyId, fake.id));
  await db.delete(companies).where(eq(companies.id, fake.id));

  // -- 4. health: degraded on stale history, ok after a fresh run
  await db
    .update(pollRuns)
    .set({
      startedAt: sql`${pollRuns.startedAt} - interval '2 hours'`,
      finishedAt: sql`${pollRuns.finishedAt} - interval '2 hours'`,
    })
    .where(sql`${pollRuns.finishedAt} is not null`);
  const degraded = await callHealth();
  record(
    "health: degraded when last poll is stale",
    degraded.status === 200 &&
      degraded.body.status === "degraded" &&
      degraded.body.checks.pollFreshness === "stale",
    `status=${degraded.body.status} ageMin=${degraded.body.checks.lastPollAgeMinutes}`,
  );

  await db
    .update(companies)
    .set({ lastPolledAt: null })
    .where(and(eq(companies.status, "active"), ne(companies.name, "Smoke Fake Co")));
  await callPoll();
  const healthy = await callHealth();
  record(
    "health: ok after a fresh successful run",
    healthy.status === 200 && healthy.body.status === "ok",
    `status=${healthy.body.status} ageMin=${healthy.body.checks.lastPollAgeMinutes} classifierRemaining=${healthy.body.checks.classifierCallsRemaining}`,
  );

  const failed = results.filter((r) => !r.pass);
  console.log("");
  console.log(
    failed.length === 0
      ? `SMOKE PR-3: PASS (${results.length}/${results.length})`
      : `SMOKE PR-3: FAIL (${results.length - failed.length}/${results.length} passed)`,
  );
  if (failed.length > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
