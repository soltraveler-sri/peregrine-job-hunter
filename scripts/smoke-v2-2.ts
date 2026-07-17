import { config } from "dotenv";
config({ path: [".env.local", ".env"] });

// Neutralize Slack before any module reads the env (see smoke-v2-1): a
// discovered PM job can route instant and would otherwise fire a real alert
// for a synthetic posting. Delete (not blank — schema requires min(1)).
const SLACK_WAS_SET = Boolean(process.env.SLACK_WEBHOOK_URL);
delete process.env.SLACK_WEBHOOK_URL;

import { readFileSync } from "node:fs";

/**
 * V2-2 smoke — feed orchestration, discovery, and dedup (DESIGN-V2 §5).
 *
 * The TheirStack live path is SKIPPED cleanly without THEIRSTACK_API_KEY (the
 * $59/mo adoption is an operator decision — §9 — and is not provisioned). The
 * provider-agnostic orchestration is proven with a SYNTHETIC in-memory feed
 * adapter: no key, no cost, no external calls.
 *
 *   0. keyless degrade: an enabled-but-unconfigured theirstack source is
 *      counted due, soft-skipped, and produces no error (§8)
 *   1. discovery: a feed posting for an unknown employer creates a 'discovered'
 *      company + a job that passes the full pipeline to a route (§5.2)
 *   2. dedup (HARD requirement): a feed posting for a watchlist company inserts
 *      ZERO rows (fingerprint collision via the canonical ATS URL); re-ingest
 *      inserts zero (§2.5, §5.2)
 *   3. prescreen: a non-PM posting is dropped before any DB write and counted (§5.3)
 *
 * All synthetic rows cleaned in FK order; the theirstack source's enabled flag
 * restored.
 */

type Assertion = { name: string; pass: boolean; detail?: string };
const results: Assertion[] = [];
function record(name: string, pass: boolean, detail?: string) {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

// Synthetic source ATS URLs (greenhouse-style so the canonical fingerprint is realistic).
const URL_WATCHLIST = "https://boards.greenhouse.io/smokewatch/jobs/9001";
const URL_DISCOVER = "https://boards.greenhouse.io/smokediscover/jobs/9002";
const URL_SALES = "https://boards.greenhouse.io/smokesales/jobs/9003";

async function main() {
  const { eq, inArray } = await import("drizzle-orm");
  const { getDb } = await import("@/db/client");
  const { companies, enrichments, jobs, notifications, feedSources } = await import("@/db/schema");
  const { getFilterPolicy, getFreshnessPolicy, getOperatorProfile, setOperatorProfile } = await import("@/core/settings");
  const { loadReadyProfile } = await import("@/llm/profile");
  const { fingerprintFromUrl } = await import("@/core/fingerprint");
  const { pollFeedSource, runFeeds } = await import("@/core/feeds");
  const { processNewJob } = await import("@/core/pipeline");
  const { createEnrichmentHook } = await import("@/llm/enrichment-hook");
  const { createClassifier } = await import("@/llm/classifier");

  const db = getDb();
  const policy = await getFilterPolicy();
  const freshnessPolicy = await getFreshnessPolicy();
  const now = new Date();
  console.log(`(SLACK_WEBHOOK_URL ${SLACK_WAS_SET ? "neutralized for this run" : "not set"})`);

  const SMOKE_NAMES = ["Smoke Watch Co", "Smoke Discovered Co", "Smoke Sales Co"];
  // Delete every synthetic row this smoke could have created (FK order). Run
  // at start too, so a crashed prior run (the watchlist job's fingerprint is
  // fixed and unique) can't block this run's setup insert.
  const purgeSmokeRows = async () => {
    const { or } = await import("drizzle-orm");
    const rows = await db
      .select({ id: companies.id })
      .from(companies)
      .where(or(inArray(companies.name, SMOKE_NAMES), eq(companies.discoveredVia, "smoke-feed")));
    const companyIds = rows.map((r) => r.id);
    if (companyIds.length === 0) return;
    const jobRows = await db.select({ id: jobs.id }).from(jobs).where(inArray(jobs.companyId, companyIds));
    const jobIds = jobRows.map((j) => j.id);
    if (jobIds.length > 0) {
      await db.delete(notifications).where(inArray(notifications.jobId, jobIds));
      await db.delete(enrichments).where(inArray(enrichments.jobId, jobIds));
      await db.delete(jobs).where(inArray(jobs.id, jobIds));
    }
    await db.delete(companies).where(inArray(companies.id, companyIds));
  };
  await purgeSmokeRows();

  // -- profile gate (seed from repo file only if absent — never clobber) ----
  if (!(await getOperatorProfile())) {
    await setOperatorProfile(readFileSync("operator/operator-profile.md", "utf8"));
    console.log("(seeded operator profile from repo file)");
  }
  await loadReadyProfile();

  // ============================ Part A: TheirStack live =====================
  if (process.env.THEIRSTACK_API_KEY) {
    const { theirstackAdapter } = await import("@/adapters/theirstack");
    const { postings } = await theirstackAdapter.fetchNew(
      { titles: policy.title.include, countryCodes: ["US"], remote: true, maxAgeDays: 2 },
      null,
    );
    const posting = postings.length > 0 ? theirstackAdapter.normalize(postings[0]) : null;
    record(
      "theirstack live: fetched ≥1 posting and normalized to a valid FeedPosting",
      postings.length >= 1 && posting !== null && posting.draft.applyUrl.startsWith("http"),
      `fetched=${postings.length}`,
    );
  } else {
    console.log("SKIP  theirstack live fetch — THEIRSTACK_API_KEY not set (degrades cleanly)");
  }

  // synthetic adapter — returns canned postings; ignores query/cursor.
  type FeedAdapter = import("@/adapters/types").FeedAdapter;
  type FeedSourceRecord = import("@/db/schema").FeedSourceRecord;
  const syntheticAdapter: FeedAdapter = {
    id: "smoke-feed",
    ready: () => true,
    async fetchNew() {
      return {
        postings: [
          { title: "Product Manager", url: URL_DISCOVER, company: "Smoke Discovered Co", location: "Remote - US", remote: true },
          { title: "Product Manager", url: URL_WATCHLIST, company: "Smoke Watch Co", location: "Remote - US", remote: true },
          { title: "Regional Sales Director", url: URL_SALES, company: "Smoke Sales Co", location: "Austin, TX", remote: false },
        ],
        nextCursor: {},
      };
    },
    normalize(raw) {
      const p = raw as { title: string; url: string; company: string; location: string; remote: boolean };
      return {
        draft: {
          source: "smoke-feed",
          title: p.title,
          locations: [p.location],
          workplaceType: p.remote ? "remote" : "unknown",
          employmentType: "full_time",
          descriptionHtml: "<p>Synthetic smoke posting for a Remote US product role.</p>",
          applyUrl: p.url,
          raw: p,
        },
        company: { name: p.company },
      };
    },
  };

  const syntheticSource = {
    id: "00000000-0000-0000-0000-0000000000ff",
    kind: "smoke-feed",
    displayName: "Smoke Feed",
    enabled: true,
    intervalMinutes: 120,
    query: { titles: policy.title.include, countryCodes: ["US"], remote: true, maxAgeDays: 2 },
    cursor: null,
    lastFetchedAt: null,
    lastSuccessAt: null,
    consecutiveFailures: 0,
    createdAt: now,
  } as FeedSourceRecord;

  // -- synthetic watchlist company + its board-polled job (dedup target) ----
  const [watchCo] = await db
    .insert(companies)
    .values({
      name: "Smoke Watch Co",
      careersUrl: "https://example.com/smoke-watch",
      atsType: "greenhouse",
      atsSlug: "smokewatch",
      status: "paused", // never polled by the cron
      origin: "watchlist",
    })
    .returning();
  await db.insert(jobs).values({
    fingerprint: fingerprintFromUrl(URL_WATCHLIST)!,
    companyId: watchCo.id,
    source: "greenhouse",
    title: "Product Manager",
    locations: ["Remote - US"],
    workplaceType: "remote",
    employmentType: "full_time",
    descriptionHtml: "<p>Board-polled watchlist job.</p>",
    applyUrl: URL_WATCHLIST,
    raw: { smoke: "v2-2" },
  });

  try {
    // ===================== Part 0: keyless degrade (soft-skip) =============
    {
      const [ts] = await db.select().from(feedSources).where(eq(feedSources.kind, "theirstack")).limit(1);
      if (ts) {
        await db.update(feedSources).set({ enabled: true }).where(eq(feedSources.id, ts.id));
        try {
          const summary = await runFeeds({ policy, now, deadlineMs: Date.now() + 30_000 });
          record(
            "keyless theirstack source: counted due, soft-skipped, no error (§8)",
            summary.feedsDue >= 1 && summary.feedsPolled === 0 && summary.errors.length === 0,
            `feedsDue=${summary.feedsDue} feedsPolled=${summary.feedsPolled} errors=${summary.errors.length}`,
          );
        } finally {
          await db.update(feedSources).set({ enabled: false }).where(eq(feedSources.id, ts.id));
        }
      } else {
        record("keyless theirstack source present", false, "no theirstack feed_sources row — run `npm run seed:feeds`");
      }
    }

    // ===================== Part 1+2+3: synthetic feed ingest ===============
    const r1 = await pollFeedSource(syntheticSource, syntheticAdapter, policy, now);

    // (1) discovery
    const [discoveredCo] = await db
      .select()
      .from(companies)
      .where(eq(companies.discoveredVia, "smoke-feed"))
      .limit(1);
    let routedOk = false;
    if (r1.newJobs.length === 1) {
      await processNewJob(r1.newJobs[0], {
        policy,
        freshnessPolicy,
        classify: createClassifier().classify,
        enrich: await createEnrichmentHook(),
        now,
        isBaselinePoll: false,
      });
      const [routed] = await db.select({ route: jobs.route }).from(jobs).where(eq(jobs.id, r1.newJobs[0].id));
      routedOk = routed?.route !== null;
    }
    record(
      "discovery: discovered company created + job routed through full pipeline (§5.2)",
      r1.discoveredCompanies === 1 &&
        discoveredCo?.origin === "discovered" &&
        discoveredCo?.status === "discovered" &&
        discoveredCo?.discoveredVia === "smoke-feed" &&
        r1.newJobs.length === 1 &&
        routedOk,
      `discovered=${r1.discoveredCompanies} origin=${discoveredCo?.origin} status=${discoveredCo?.status} newJobs=${r1.newJobs.length} routed=${routedOk}`,
    );

    // (2) dedup vs watchlist — the watchlist posting inserted ZERO rows and
    //     resolved to the existing watchlist company (not a new discovered one).
    //     The board-covered skip (§5.2) drops it before insert because Smoke
    //     Watch Co is a board-polled watchlist company; the fingerprint upsert
    //     is the second line of defence. Either way: zero new rows.
    const watchJobs = await db.select({ id: jobs.id }).from(jobs).where(eq(jobs.companyId, watchCo.id));
    const [watchAfter] = await db.select({ origin: companies.origin }).from(companies).where(eq(companies.id, watchCo.id));
    record(
      "dedup: feed posting for a board-polled watchlist company inserts ZERO rows",
      r1.jobsNew === 1 && watchJobs.length === 1 && watchAfter?.origin === "watchlist" && r1.boardDeduped === 1,
      `jobsNew=${r1.jobsNew} (discovery only) boardDeduped=${r1.boardDeduped} watchlistJobs=${watchJobs.length} watchOrigin=${watchAfter?.origin}`,
    );

    // (3) prescreen — the sales posting dropped before any DB write, counted.
    const salesCo = await db.select({ id: companies.id }).from(companies).where(eq(companies.name, "Smoke Sales Co"));
    record(
      "prescreen: non-PM posting dropped before insert + counted, no company created (§5.3)",
      r1.postingsSeen === 3 && r1.prescreenDropped === 1 && salesCo.length === 0,
      `seen=${r1.postingsSeen} dropped=${r1.prescreenDropped} salesCompanies=${salesCo.length}`,
    );

    // (2b) re-ingest the SAME payload → zero new rows, zero new companies.
    const r2 = await pollFeedSource(syntheticSource, syntheticAdapter, policy, now);
    record(
      "dedup: re-ingesting the same payload inserts ZERO rows and creates no company",
      r2.jobsNew === 0 && r2.discoveredCompanies === 0 && r2.prescreenDropped === 1,
      `jobsNew=${r2.jobsNew} discovered=${r2.discoveredCompanies} dropped=${r2.prescreenDropped}`,
    );
  } finally {
    await purgeSmokeRows();
    console.log("(synthetic rows cleaned up, theirstack enabled flag restored)");
  }

  const failed = results.filter((r) => !r.pass);
  console.log("");
  console.log(
    failed.length === 0
      ? `SMOKE V2-2: PASS (${results.length}/${results.length})`
      : `SMOKE V2-2: FAIL (${results.length - failed.length}/${results.length} passed)`,
  );
  if (failed.length > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
