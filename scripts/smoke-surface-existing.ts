import { config } from "dotenv";
config({ path: [".env.local", ".env"] });

// Cap to digest is the guarantee, but neutralize Slack defensively anyway.
const SLACK_WAS_SET = Boolean(process.env.SLACK_WEBHOOK_URL);
delete process.env.SLACK_WEBHOOK_URL;

/**
 * Surface-existing smoke (DESIGN-V2 §5.6 companion).
 *
 *   1. an in-criteria stale role at an ACTIVE company → filterOutcome 'passed',
 *      enriched, routed to DIGEST (never instant), so it joins the next digest
 *   2. a non-PM stale role → re-filtered to title_mismatch, never enriched
 *   3. idempotent: a second run finds zero stale candidates
 *
 * All synthetic rows cleaned in FK order.
 */

type Assertion = { name: string; pass: boolean; detail?: string };
const results: Assertion[] = [];
function record(name: string, pass: boolean, detail?: string) {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

const CO_NAME = "Smoke Surface Co";

async function main() {
  const { eq, inArray } = await import("drizzle-orm");
  const { getDb } = await import("@/db/client");
  const { companies, enrichments, jobs, notifications } = await import("@/db/schema");
  const { getFilterPolicy, getOperatorProfile, setOperatorProfile } = await import("@/core/settings");
  const { loadReadyProfile } = await import("@/llm/profile");
  const { createEnrichmentHook } = await import("@/llm/enrichment-hook");
  const { createClassifier } = await import("@/llm/classifier");
  const { surfaceExistingRoles } = await import("@/core/surface-existing");

  const db = getDb();
  const policy = await getFilterPolicy();
  const now = new Date();
  console.log(`(SLACK_WEBHOOK_URL ${SLACK_WAS_SET ? "neutralized for this run" : "not set"})`);

  const purge = async () => {
    const cos = await db.select({ id: companies.id }).from(companies).where(eq(companies.name, CO_NAME));
    const ids = cos.map((c) => c.id);
    if (ids.length === 0) return;
    const js = await db.select({ id: jobs.id }).from(jobs).where(inArray(jobs.companyId, ids));
    const jids = js.map((j) => j.id);
    if (jids.length > 0) {
      await db.delete(notifications).where(inArray(notifications.jobId, jids));
      await db.delete(enrichments).where(inArray(enrichments.jobId, jids));
      await db.delete(jobs).where(inArray(jobs.id, jids));
    }
    await db.delete(companies).where(inArray(companies.id, ids));
  };
  await purge();

  if (!(await getOperatorProfile())) {
    const { readFileSync } = await import("node:fs");
    await setOperatorProfile(readFileSync("operator/operator-profile.md", "utf8"));
  }
  await loadReadyProfile();

  // Active watchlist company with a baseline-grounded back-catalog.
  const [co] = await db
    .insert(companies)
    .values({
      name: CO_NAME,
      careersUrl: "https://example.com/smoke-surface",
      atsType: "greenhouse",
      atsSlug: "smokesurface",
      status: "active",
      origin: "watchlist",
    })
    .returning();

  const postedAt = new Date(now.getTime() - 5 * 24 * 3600_000); // 5 days ago (existing, open)
  const mkStale = (suffix: string, title: string) => ({
    fingerprint: `smoke-surface-${suffix}`,
    companyId: co.id,
    source: "greenhouse",
    title,
    locations: ["Remote - US"],
    workplaceType: "remote" as const,
    employmentType: "full_time" as const,
    descriptionHtml:
      "<p>Own the product roadmap end to end: customer discovery, prioritization, and shipping with a small team. Work directly with the founders.</p>",
    applyUrl: `https://boards.greenhouse.io/smokesurface/jobs/${suffix}`,
    postedAt,
    filterOutcome: "stale" as const,
    route: null,
    status: "new" as const,
    raw: { smoke: "surface" },
  });
  await db.insert(jobs).values([
    mkStale("pm", "Product Manager"),
    mkStale("ae", "Account Executive, Enterprise"),
  ]);

  try {
    const r = await surfaceExistingRoles({
      policy,
      enrich: await createEnrichmentHook(),
      classify: createClassifier().classify,
      now,
      deadlineMs: Date.now() + 120_000,
      companyId: co.id,
    });
    record(
      "found the company's 2 stale roles as candidates",
      r.staleCandidates === 2 && r.companiesTouched === 1,
      `candidates=${r.staleCandidates} companies=${r.companiesTouched}`,
    );

    const [pm] = await db
      .select({ outcome: jobs.filterOutcome, route: jobs.route, id: jobs.id })
      .from(jobs)
      .where(eq(jobs.fingerprint, "smoke-surface-pm"));
    const pmEnrich = await db.select({ score: enrichments.score }).from(enrichments).where(eq(enrichments.jobId, pm.id));
    record(
      "in-criteria role → passed, enriched, routed to DIGEST (never instant)",
      pm.outcome === "passed" && pm.route !== "instant" && pm.route !== null && pmEnrich.length === 1,
      `outcome=${pm.outcome} route=${pm.route} enrichmentRows=${pmEnrich.length} score=${pmEnrich[0]?.score}`,
    );

    const [ae] = await db
      .select({ outcome: jobs.filterOutcome, route: jobs.route })
      .from(jobs)
      .where(eq(jobs.fingerprint, "smoke-surface-ae"));
    record(
      "non-PM role → re-filtered to title_mismatch, not enriched, not routed",
      ae.outcome === "title_mismatch" && ae.route === null,
      `outcome=${ae.outcome} route=${ae.route}`,
    );

    // Idempotent: nothing stale remains at this company.
    const r2 = await surfaceExistingRoles({
      policy,
      enrich: await createEnrichmentHook(),
      classify: createClassifier().classify,
      now,
      deadlineMs: Date.now() + 30_000,
      companyId: co.id,
    });
    record("idempotent: a second run finds zero stale candidates", r2.staleCandidates === 0, `candidates=${r2.staleCandidates}`);
  } finally {
    await purge();
    console.log("(synthetic rows cleaned up)");
  }

  const failed = results.filter((r) => !r.pass);
  console.log("");
  console.log(
    failed.length === 0
      ? `SMOKE SURFACE-EXISTING: PASS (${results.length}/${results.length})`
      : `SMOKE SURFACE-EXISTING: FAIL (${results.length - failed.length}/${results.length} passed)`,
  );
  if (failed.length > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
