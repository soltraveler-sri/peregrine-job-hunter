import { config } from "dotenv";
config({ path: [".env.local", ".env"] });

// Neutralize Slack for the whole run BEFORE any module reads the env (getEnv
// caches on first call, which happens inside the dynamic imports in main()).
// A backfilled fresh high-scorer routes instant and would otherwise fire a
// REAL alert to the operator's channel for a synthetic job. Deleting the var
// (not blanking it — the schema requires min(1)) makes slackConfigured()
// false, so sendInstantAlert no-ops after claiming its row (which we clean up).
const SLACK_WEBHOOK_URL_WAS_SET = Boolean(process.env.SLACK_WEBHOOK_URL);
delete process.env.SLACK_WEBHOOK_URL;

import { readFileSync } from "node:fs";

/**
 * V2-1 smoke — live against the real DB (DESIGN-V2 §6 backfill, §5.5 freshness).
 *
 *   1. cap-starved passed job → backfill scores it, routes it, counter recorded
 *   2. stale (>24h) high-scorer → routes digest, never a late instant ping
 *   3. location_unknown + classifier_unavailable job → re-classified
 *
 * Isolation against the shared prod DB + live cron: a PAUSED synthetic company
 * (never polled), hashed fingerprints, and cap-isolation so runBackfill
 * processes exactly the one synthetic job under test (newest-first + headroom
 * set to reserve+1). All synthetic rows cleaned in FK order; caps restored.
 */

type Assertion = { name: string; pass: boolean; detail?: string };
const results: Assertion[] = [];

function record(name: string, pass: boolean, detail?: string) {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

async function main() {
  const { createHash } = await import("node:crypto");
  const { eq, inArray } = await import("drizzle-orm");
  const { getDb } = await import("@/db/client");
  const { companies, enrichments, jobs, notifications } = await import("@/db/schema");
  const { getLlmCaps, getOperatorProfile, setOperatorProfile, getFilterPolicy, getFreshnessPolicy, writeSetting, SETTING_KEYS } =
    await import("@/core/settings");
  const { llmCapsSchema } = await import("@/core/types");
  const { computeRoute } = await import("@/core/routing");
  const { loadReadyProfile } = await import("@/llm/profile");
  const { createEnrichmentHook } = await import("@/llm/enrichment-hook");
  const { createClassifier } = await import("@/llm/classifier");
  const { getUsageThisWeek } = await import("@/llm/caps");
  const { runBackfill, BACKFILL_RESERVE } = await import("@/core/backfill");

  const db = getDb();
  const policy = await getFilterPolicy();
  const freshnessPolicy = await getFreshnessPolicy();
  const originalCaps = await getLlmCaps();

  console.log(`(SLACK_WEBHOOK_URL ${SLACK_WEBHOOK_URL_WAS_SET ? "neutralized for this run" : "not set"})`);

  // -- profile gate (seed from repo file only if absent — never clobber) ----
  if (!(await getOperatorProfile())) {
    await setOperatorProfile(readFileSync("operator/operator-profile.md", "utf8"));
    console.log("(seeded operator profile from repo file)");
  }
  await loadReadyProfile(); // throws loudly if the profile/vocabulary is unusable

  const setCaps = (classifierWeekly: number, enrichmentWeekly: number) =>
    writeSetting(SETTING_KEYS.llmCaps, llmCapsSchema, { classifierWeekly, enrichmentWeekly });

  // -- synthetic fixtures on a paused company -------------------------------
  const [co] = await db
    .insert(companies)
    .values({
      name: "Smoke V2-1 Co",
      careersUrl: "https://example.com/smoke-v2-1",
      atsType: "greenhouse",
      atsSlug: "smoke-v2-1",
      tier: "A",
      stage: "series_a",
      industryTags: ["ai", "devtools"],
      status: "paused", // never polled by the cron
    })
    .returning();

  const now = new Date();
  const fp = (n: number) => createHash("sha256").update(`smoke-v2-1|${co.id}|${n}`).digest("hex");
  const hoursAgo = (h: number) => new Date(now.getTime() - h * 60 * 60 * 1000);

  // jobA: fresh, cap-starved passed job (assertion 1). Newest of all.
  // jobB: stale (48h) cap-starved high-scorer (assertion 2).
  // jobC: fresh, location_unknown + classifier_unavailable (assertion 3).
  const [jobA, jobB, jobC] = await db
    .insert(jobs)
    .values([
      {
        fingerprint: fp(1),
        companyId: co.id,
        source: "greenhouse",
        title: "Founding Product Manager",
        locations: ["Remote - US"],
        workplaceType: "remote",
        locationEligibility: "eligible",
        employmentType: "full_time",
        descriptionHtml:
          "<p>Series A AI devtools startup seeks its first product hire. Own the loop from customer discovery to shipped product, working directly with the founders. Remote US.</p>",
        applyUrl: "https://example.com/smoke-v2-1/jobs/1",
        firstSeenAt: now,
        filterOutcome: "passed",
        filterFlags: [],
        route: "digest", // cap_exceeded placeholder state
        raw: { smoke: "v2-1" },
      },
      {
        fingerprint: fp(2),
        companyId: co.id,
        source: "greenhouse",
        title: "Founding Product Manager",
        locations: ["Remote - US"],
        workplaceType: "remote",
        locationEligibility: "eligible",
        employmentType: "full_time",
        descriptionHtml:
          "<p>Series A AI devtools startup seeks its first product hire. Own the loop from customer discovery to shipped product, working directly with the founders. Remote US.</p>",
        applyUrl: "https://example.com/smoke-v2-1/jobs/2",
        firstSeenAt: hoursAgo(48), // STALE
        filterOutcome: "passed",
        filterFlags: [],
        route: "digest",
        raw: { smoke: "v2-1" },
      },
      {
        fingerprint: fp(3),
        companyId: co.id,
        source: "greenhouse",
        title: "Product Manager",
        locations: ["Our HQ"],
        workplaceType: "unknown",
        locationEligibility: "unknown",
        employmentType: "full_time",
        descriptionHtml:
          "<p>This role is fully onsite at our Austin, Texas office. Drive the product roadmap for our payments team.</p>",
        applyUrl: "https://example.com/smoke-v2-1/jobs/3",
        firstSeenAt: new Date(now.getTime() - 60_000), // newest UNKNOWN, but older than jobA
        normalizationMethod: "rules",
        normalizationRule: "no_signal+classifier_unavailable",
        filterOutcome: "passed",
        filterFlags: ["location_unknown"],
        raw: { smoke: "v2-1" },
      },
    ])
    .returning();
  const synthIds = [jobA.id, jobB.id, jobC.id];

  // cap_exceeded placeholders for jobA and jobB (score null + flag).
  await db.insert(enrichments).values([
    { jobId: jobA.id, score: null, flags: { cap_exceeded: true } },
    { jobId: jobB.id, score: null, flags: { cap_exceeded: true } },
  ]);

  const enrich = await createEnrichmentHook();
  const { classify } = createClassifier();

  try {
    // == Assertion 2 first: stale high-scorer → digest, never instant ========
    // Direct hook call (mirrors backfill's per-job op) with a stale freshness;
    // jobB is not the newest so it can't be cap-isolated via runBackfill.
    {
      const u = await getUsageThisWeek();
      await setCaps(originalCaps.classifierWeekly, u.enrichment.used + BACKFILL_RESERVE + 2);
      await db.delete(enrichments).where(eq(enrichments.jobId, jobB.id)); // drop placeholder
      const staleFreshness = { effectiveAt: jobB.firstSeenAt, now };
      const { llmCalled } = await enrich({
        job: jobB,
        locationEligibility: jobB.locationEligibility,
        flags: jobB.filterFlags,
        freshness: staleFreshness,
      });
      const [row] = await db.select().from(enrichments).where(eq(enrichments.jobId, jobB.id));
      const [after] = await db
        .select({ route: jobs.route, status: jobs.status })
        .from(jobs)
        .where(eq(jobs.id, jobB.id));
      const score = row?.score ?? null;
      const routeStale = computeRoute(score, "eligible", policy, staleFreshness);
      const routeIfFresh = computeRoute(score, "eligible", policy);
      const demonstratedDowngrade = routeIfFresh === "instant" && routeStale === "digest";
      record(
        "stale (>24h) backfill job never routes instant (§5.5)",
        llmCalled &&
          after?.route !== "instant" &&
          after?.route === routeStale &&
          after?.status === "new",
        `score=${score} route=${after?.route} (fresh would be ${routeIfFresh}; ` +
          `${demonstratedDowngrade ? "instant→digest downgrade demonstrated" : "score below instant threshold — gate vacuously holds"})`,
      );
    }

    // == Assertion 1: cap-starved passed job → scored + routed + counter =====
    {
      const u = await getUsageThisWeek();
      // allow exactly one enrichment (jobA is newest), block classification.
      await setCaps(u.classifier.used + BACKFILL_RESERVE, u.enrichment.used + BACKFILL_RESERVE + 1);
      const res = await runBackfill({
        policy,
        freshnessPolicy,
        enrich,
        classify,
        now,
        deadlineMs: Date.now() + 60_000,
      });
      const rows = await db.select().from(enrichments).where(eq(enrichments.jobId, jobA.id));
      const [after] = await db.select({ route: jobs.route }).from(jobs).where(eq(jobs.id, jobA.id));
      const scored = rows.length === 1 && rows[0].score !== null && (rows[0].tokensIn ?? 0) > 0;
      record(
        "cap-starved passed job backfilled: scored, single enrichment row, routed, counter recorded",
        res.enrichments === 1 && scored && after?.route !== null,
        `backfilledEnrichments=${res.enrichments} enrichmentRows=${rows.length} score=${rows[0]?.score} route=${after?.route}`,
      );
    }

    // == Assertion 3: location_unknown → re-classified =======================
    {
      const u = await getUsageThisWeek();
      // allow exactly one classification (jobC is newest unknown), block enrichment.
      await setCaps(u.classifier.used + BACKFILL_RESERVE + 1, u.enrichment.used + BACKFILL_RESERVE);
      const before = await getUsageThisWeek();
      const res = await runBackfill({
        policy,
        freshnessPolicy,
        enrich,
        classify,
        now,
        deadlineMs: Date.now() + 60_000,
      });
      const after = await getUsageThisWeek();
      const [jc] = await db
        .select({
          eligibility: jobs.locationEligibility,
          method: jobs.normalizationMethod,
          rule: jobs.normalizationRule,
          outcome: jobs.filterOutcome,
          status: jobs.status,
        })
        .from(jobs)
        .where(eq(jobs.id, jobC.id));
      record(
        "location_unknown job re-classified: eligibility resolved, classifier spent, status untouched",
        res.classifications === 1 &&
          jc?.eligibility !== "unknown" &&
          !jc?.rule?.includes("classifier_unavailable") &&
          after.classifier.used > before.classifier.used &&
          jc?.status === "new",
        `backfilledClassifications=${res.classifications} eligibility=${jc?.eligibility} method=${jc?.method} rule=${jc?.rule} outcome=${jc?.outcome} status=${jc?.status}`,
      );
    }
  } finally {
    await setCaps(originalCaps.classifierWeekly, originalCaps.enrichmentWeekly);
    // FK order: notifications → enrichments → jobs → company.
    await db.delete(notifications).where(inArray(notifications.jobId, synthIds));
    await db.delete(enrichments).where(inArray(enrichments.jobId, synthIds));
    await db.delete(jobs).where(inArray(jobs.id, synthIds));
    await db.delete(companies).where(eq(companies.id, co.id));
    console.log("(caps restored, synthetic rows cleaned up)");
  }

  const failed = results.filter((r) => !r.pass);
  console.log("");
  console.log(
    failed.length === 0
      ? `SMOKE V2-1: PASS (${results.length}/${results.length})`
      : `SMOKE V2-1: FAIL (${results.length - failed.length}/${results.length} passed)`,
  );
  if (failed.length > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
