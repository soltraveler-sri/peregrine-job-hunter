import { config } from "dotenv";
config({ path: [".env.local", ".env"] });

// Neutralize Slack before any module reads the env (see smoke-v2-2): a fresh
// discovered PM job can route instant and would otherwise fire a real alert
// for a smoke-ingested posting. Delete (not blank — schema requires min(1)).
const SLACK_WAS_SET = Boolean(process.env.SLACK_WEBHOOK_URL);
delete process.env.SLACK_WEBHOOK_URL;

/**
 * Jobicy smoke — the first LIVE beyond-the-watchlist feed (DESIGN-V2 §5).
 *
 *   A. LIVE FETCH: the real Jobicy API returns ≥1 product-manager posting that
 *      normalizes to a valid FeedPosting (proves the adapter vs production).
 *   B. LIVE INGEST: pollFeedSource on real Jobicy data creates 'discovered'
 *      companies + jobs, carries real postedAt + descriptions, and one job
 *      flows through the full normalize→filter→enrich→route pipeline.
 *   C. BOARD-COVERED SKIP (the new dedup rule, deterministic/synthetic): a
 *      posting for a board-polled watchlist company is SKIPPED (zero rows); a
 *      posting for a resolve_failed watchlist company is INGESTED (gap-fill);
 *      an unlisted employer becomes a 'discovered' company.
 *
 * Cleanup is surgical: Part B deletes only the jobicy companies/jobs THIS run
 * created (diffed against a pre-run snapshot), so it never harms real
 * discovered data once Jobicy is live in prod. All runs against the shared DB.
 */

type Assertion = { name: string; pass: boolean; detail?: string };
const results: Assertion[] = [];
function record(name: string, pass: boolean, detail?: string) {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

const SYNTH_NAMES = ["Smoke Jobicy Active", "Smoke Jobicy Failed", "Smoke Jobicy New Co"];

async function main() {
  const { eq, inArray } = await import("drizzle-orm");
  const { getDb } = await import("@/db/client");
  const { companies, enrichments, jobs, notifications } = await import("@/db/schema");
  const { getFilterPolicy, getFreshnessPolicy, getOperatorProfile, setOperatorProfile } = await import("@/core/settings");
  const { loadReadyProfile } = await import("@/llm/profile");
  const { jobicyAdapter } = await import("@/adapters/jobicy");
  const { pollFeedSource } = await import("@/core/feeds");
  const { processNewJob } = await import("@/core/pipeline");
  const { createEnrichmentHook } = await import("@/llm/enrichment-hook");
  const { createClassifier } = await import("@/llm/classifier");

  const db = getDb();
  const policy = await getFilterPolicy();
  const freshnessPolicy = await getFreshnessPolicy();
  const now = new Date();
  console.log(`(SLACK_WEBHOOK_URL ${SLACK_WAS_SET ? "neutralized for this run" : "not set"})`);

  type FeedAdapter = import("@/adapters/types").FeedAdapter;
  type FeedSourceRecord = import("@/db/schema").FeedSourceRecord;
  const mkSource = (kind: string): FeedSourceRecord =>
    ({
      id: "00000000-0000-0000-0000-0000000000fe",
      kind,
      displayName: kind,
      enabled: true,
      intervalMinutes: 240,
      query: { titles: policy.title.include, countryCodes: ["US"], remote: true, maxAgeDays: 2 },
      cursor: null,
      lastFetchedAt: null,
      lastSuccessAt: null,
      consecutiveFailures: 0,
      createdAt: now,
    }) as FeedSourceRecord;

  const deleteJobsAndCompanies = async (companyIds: string[], extraJobIds: string[] = []) => {
    const jobIds = new Set(extraJobIds);
    if (companyIds.length > 0) {
      const rows = await db.select({ id: jobs.id }).from(jobs).where(inArray(jobs.companyId, companyIds));
      rows.forEach((r) => jobIds.add(r.id));
    }
    const ids = [...jobIds];
    if (ids.length > 0) {
      await db.delete(notifications).where(inArray(notifications.jobId, ids));
      await db.delete(enrichments).where(inArray(enrichments.jobId, ids));
      await db.delete(jobs).where(inArray(jobs.id, ids));
    }
    if (companyIds.length > 0) await db.delete(companies).where(inArray(companies.id, companyIds));
  };

  // Clean any synthetic Part-C leftovers from a crashed prior run.
  const synthRows = await db.select({ id: companies.id }).from(companies).where(inArray(companies.name, SYNTH_NAMES));
  await deleteJobsAndCompanies(synthRows.map((r) => r.id));

  if (!(await getOperatorProfile())) {
    const { readFileSync } = await import("node:fs");
    await setOperatorProfile(readFileSync("operator/operator-profile.md", "utf8"));
    console.log("(seeded operator profile from repo file)");
  }
  await loadReadyProfile();

  // ====================== Part A: LIVE fetch + normalize ====================
  const { postings } = await jobicyAdapter.fetchNew(
    { titles: policy.title.include, countryCodes: ["US"], remote: true, maxAgeDays: 2 },
    null,
  );
  const normalized = postings.map((p) => jobicyAdapter.normalize(p));
  const pmPostings = normalized.filter((p) => /product (manager|owner)/i.test(p.draft.title));
  record(
    "live: Jobicy returned ≥1 PM posting that normalizes to a valid FeedPosting",
    postings.length >= 1 &&
      pmPostings.length >= 1 &&
      pmPostings.every((p) => p.draft.applyUrl.startsWith("http") && p.draft.workplaceType === "remote"),
    `fetched=${postings.length} pmTitles=${pmPostings.length}`,
  );

  // ====================== Part B: LIVE ingest + pipeline ====================
  const beforeJobicy = new Set(
    (await db.select({ id: companies.id }).from(companies).where(eq(companies.discoveredVia, "jobicy"))).map((r) => r.id),
  );
  let createdJobicyIds: string[] = [];
  let ingestedJobIds: string[] = [];
  try {
    const r = await pollFeedSource(mkSource("jobicy"), jobicyAdapter, policy, now);
    ingestedJobIds = r.newJobs.map((j) => j.id);

    const afterJobicy = await db.select({ id: companies.id }).from(companies).where(eq(companies.discoveredVia, "jobicy"));
    createdJobicyIds = afterJobicy.map((r2) => r2.id).filter((id) => !beforeJobicy.has(id));

    record(
      "live: ingest created discovered companies + jobs from real Jobicy data (§5.2)",
      r.postingsSeen >= 1 && r.newJobs.length >= 1 && r.discoveredCompanies >= 1,
      `seen=${r.postingsSeen} dropped=${r.prescreenDropped} boardDeduped=${r.boardDeduped} new=${r.jobsNew} discovered=${r.discoveredCompanies}`,
    );

    const withDate = r.newJobs.filter((j) => j.postedAt).length;
    const withDesc = r.newJobs.filter((j) => (j.descriptionHtml ?? "").length > 0).length;
    record(
      "live: ingested jobs carry real postedAt (freshness) + descriptions (enrichment input)",
      withDate >= 1 && withDesc >= 1,
      `withPostedAt=${withDate}/${r.newJobs.length} withDescription=${withDesc}/${r.newJobs.length}`,
    );

    // Push exactly one job through the full pipeline (cap-frugal). Most Jobicy
    // inventory is several days old, so it is typically grounded as 'stale' by
    // the freshness gate (§5.6) — a VALID end-to-end outcome (filterOutcome set,
    // route null); only postings within the ingest window route + can alert.
    let pipelineOk = false;
    let outcomeDetail = "no jobs to process";
    if (r.newJobs.length >= 1) {
      await processNewJob(r.newJobs[0], {
        policy,
        freshnessPolicy,
        classify: createClassifier().classify,
        enrich: await createEnrichmentHook(),
        now,
        isBaselinePoll: false,
      });
      const [row] = await db
        .select({ outcome: jobs.filterOutcome, route: jobs.route })
        .from(jobs)
        .where(eq(jobs.id, r.newJobs[0].id));
      pipelineOk = row?.outcome !== null && row?.outcome !== undefined;
      outcomeDetail = `filterOutcome=${row?.outcome} route=${row?.route ?? "(null — grounded/stale)"}`;
    }
    record(
      "live: a discovered Jobicy job is processed end-to-end (routed if fresh, grounded if stale)",
      pipelineOk,
      outcomeDetail,
    );
  } finally {
    await deleteJobsAndCompanies(createdJobicyIds, ingestedJobIds);
    console.log(`(cleaned up ${createdJobicyIds.length} discovered companies + ${ingestedJobIds.length} ingested jobs)`);
  }

  // ====================== Part C: board-covered skip ========================
  const [activeCo] = await db
    .insert(companies)
    .values({
      name: "Smoke Jobicy Active",
      careersUrl: "https://example.com/sja",
      atsType: "greenhouse",
      atsSlug: "smokejobicyactive",
      status: "active", // board-polled → feed postings must be skipped
      origin: "watchlist",
    })
    .returning();
  const [failedCo] = await db
    .insert(companies)
    .values({
      name: "Smoke Jobicy Failed",
      careersUrl: "https://example.com/sjf",
      status: "resolve_failed", // no board polls it → feed fills the gap
      origin: "watchlist",
    })
    .returning();

  const syntheticAdapter: FeedAdapter = {
    id: "smoke-jobicy",
    ready: () => true,
    async fetchNew() {
      const mk = (company: string, slug: string) => ({
        title: "Product Manager",
        url: `https://jobicy.com/jobs/${slug}`,
        company,
        geo: "USA",
      });
      return {
        postings: [
          mk("Smoke Jobicy Active", "sja-1"),
          mk("Smoke Jobicy Failed", "sjf-1"),
          mk("Smoke Jobicy New Co", "snc-1"),
        ],
        nextCursor: {},
      };
    },
    normalize(raw) {
      const p = raw as { title: string; url: string; company: string; geo: string };
      return {
        draft: {
          source: "smoke-jobicy",
          title: p.title,
          locations: [p.geo],
          workplaceType: "remote",
          employmentType: "full_time",
          descriptionHtml: "<p>Synthetic Jobicy-style proxy-URL posting.</p>",
          applyUrl: p.url,
          raw: p,
        },
        company: { name: p.company },
      };
    },
  };

  try {
    const r = await pollFeedSource(mkSource("smoke-jobicy"), syntheticAdapter, policy, now);
    const activeJobs = await db.select({ id: jobs.id }).from(jobs).where(eq(jobs.companyId, activeCo.id));
    const failedJobs = await db.select({ id: jobs.id }).from(jobs).where(eq(jobs.companyId, failedCo.id));
    const [newCo] = await db.select({ id: companies.id, origin: companies.origin, status: companies.status }).from(companies).where(eq(companies.name, "Smoke Jobicy New Co"));

    record(
      "skip: posting for a board-polled (active) watchlist company inserts ZERO rows",
      r.boardDeduped === 1 && activeJobs.length === 0,
      `boardDeduped=${r.boardDeduped} activeCompanyJobs=${activeJobs.length}`,
    );
    record(
      "gap-fill: posting for a resolve_failed watchlist company IS ingested",
      failedJobs.length === 1,
      `resolveFailedCompanyJobs=${failedJobs.length}`,
    );
    record(
      "discovery: unlisted employer becomes a 'discovered' company with its job",
      r.discoveredCompanies === 1 && newCo?.origin === "discovered" && newCo?.status === "discovered",
      `discovered=${r.discoveredCompanies} newCoOrigin=${newCo?.origin} newCoStatus=${newCo?.status} jobsNew=${r.jobsNew}`,
    );
  } finally {
    const rows = await db.select({ id: companies.id }).from(companies).where(inArray(companies.name, SYNTH_NAMES));
    await deleteJobsAndCompanies(rows.map((r2) => r2.id));
    console.log("(synthetic Part-C rows cleaned up)");
  }

  const failed = results.filter((r) => !r.pass);
  console.log("");
  console.log(
    failed.length === 0
      ? `SMOKE JOBICY: PASS (${results.length}/${results.length})`
      : `SMOKE JOBICY: FAIL (${results.length - failed.length}/${results.length} passed)`,
  );
  if (failed.length > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
