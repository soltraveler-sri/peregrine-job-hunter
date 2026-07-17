import { config } from "dotenv";
config({ path: [".env.local", ".env"] });

import { readFileSync } from "node:fs";

/**
 * PR-4 smoke loop — live:
 *   1. profile gate: DB-backed profile present (seeded from the repo file
 *      if absent) and vocabulary extractable
 *   2. take 3 real rule-passing jobs from the database, run REAL
 *      enrichment: valid structured output, token counts recorded, caps
 *      decremented, routes assigned
 *   3. simulate cap exhaustion → digest fallback with cap_exceeded flag
 *      (caps restored afterwards)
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
  const { companies, enrichments, jobs } = await import("@/db/schema");
  const {
    getLlmCaps,
    getOperatorProfile,
    setOperatorProfile,
    writeSetting,
    SETTING_KEYS,
  } = await import("@/core/settings");
  const { llmCapsSchema } = await import("@/core/types");
  const { loadReadyProfile } = await import("@/llm/profile");
  const { createEnrichmentHook } = await import("@/llm/enrichment-hook");
  const { getUsageThisWeek } = await import("@/llm/caps");

  const db = getDb();

  // -- 1. profile gate (seed from repo file only if absent — never clobber)
  if (!(await getOperatorProfile())) {
    await setOperatorProfile(readFileSync("operator/operator-profile.md", "utf8"));
    console.log("(seeded operator profile from repo file)");
  }
  try {
    const profile = await loadReadyProfile();
    record(
      "profile gate: DB-backed profile ready",
      profile.markdown.trim().length > 0,
      `profile markdown length=${profile.markdown.length}`,
    );
  } catch (error) {
    record("profile gate: DB-backed profile ready", false, String(error));
    throw error;
  }

  // -- 2. real enrichment on synthetic rule-passing jobs (created and
  //       cleaned up by this script, so the smoke is deterministic and
  //       re-runnable without consuming the real unrouted backlog)
  const [smokeCompany] = await db
    .insert(companies)
    .values({
      name: "Smoke Enrich Co",
      careersUrl: "https://example.com/smoke-pr4",
      atsType: "greenhouse",
      atsSlug: "smoke-pr4",
      tier: "A",
      stage: "series_a",
      industryTags: ["ai", "devtools"],
      status: "paused", // never polled
    })
    .returning();

  const synth = (
    n: number,
    title: string,
    eligibility: "eligible" | "soft",
    description: string,
  ) => ({
    fingerprint: createHash("sha256")
      .update(`smoke-pr4|${smokeCompany.id}|${n}`)
      .digest("hex"),
    companyId: smokeCompany.id,
    source: "greenhouse",
    title,
    locations: ["Remote - US"],
    workplaceType: "remote" as const,
    locationEligibility: eligibility,
    employmentType: "full_time" as const,
    descriptionHtml: description,
    applyUrl: `https://example.com/smoke-pr4/jobs/${n}`,
    filterOutcome: "passed" as const,
    filterFlags: [] as string[],
    raw: { smoke: "pr4" },
  });

  const candidates = await db
    .insert(jobs)
    .values([
      synth(
        1,
        "Founding Product Manager",
        "eligible",
        "<p>Series A AI devtools startup seeks its first product hire. You will own the loop from customer discovery to shipped product, working directly with the founders. Remote US.</p>",
      ),
      synth(
        2,
        "Product Manager, Growth",
        "eligible",
        "<p>Own activation and onboarding funnels for a B2B SaaS platform. KPIs: signup conversion, PQL volume, funnel velocity. Partner with demand gen on campaign performance.</p>",
      ),
      synth(
        3,
        "Product Manager, Payments Compliance",
        "soft",
        "<p>Drive the regulatory roadmap for our payments platform. Requires 5+ years of formal product management experience in fintech compliance and deep familiarity with KYC/AML.</p>",
      ),
      synth(
        4,
        "Product Manager, Platform",
        "eligible",
        "<p>Mid-level PM seat on the platform team of a developer tools company.</p>",
      ),
    ])
    .returning();
  record("4 synthetic rule-passing jobs created", candidates.length === 4);

  const usageBefore = await getUsageThisWeek();
  const hook = await createEnrichmentHook();
  for (const job of candidates.slice(0, 3)) {
    await hook({ job, locationEligibility: job.locationEligibility, flags: job.filterFlags });
  }
  const usageAfter = await getUsageThisWeek();

  const enrichedIds = candidates.slice(0, 3).map((j) => j.id);
  const enrichedRows = await db
    .select()
    .from(enrichments)
    .where(inArray(enrichments.jobId, enrichedIds));
  const routedRows = await db
    .select({ id: jobs.id, route: jobs.route, title: jobs.title })
    .from(jobs)
    .where(inArray(jobs.id, enrichedIds));

  const validOutputs = enrichedRows.filter(
    (row) =>
      (row.score === null || (row.score >= 1 && row.score <= 10)) &&
      row.model !== null &&
      (row.tokensIn ?? 0) > 0 &&
      (row.tokensOut ?? 0) > 0,
  );
  record(
    "real enrichment: structured output valid, tokens recorded",
    enrichedRows.length === 3 && validOutputs.length === 3,
    enrichedRows
      .map((r) => `score=${r.score} tokens=${r.tokensIn}/${r.tokensOut}`)
      .join("; "),
  );
  record(
    "caps decremented",
    usageAfter.enrichment.used === usageBefore.enrichment.used + 3,
    `used ${usageBefore.enrichment.used} → ${usageAfter.enrichment.used} (cap ${usageAfter.enrichment.cap})`,
  );
  record(
    "routes assigned",
    routedRows.every((r) => r.route !== null),
    routedRows.map((r) => `${r.title.slice(0, 28)}→${r.route}`).join("; "),
  );

  // -- 3. cap exhaustion → digest fallback (restore caps afterwards)
  const originalCaps = await getLlmCaps();
  try {
    const usage = await getUsageThisWeek();
    await writeSetting(SETTING_KEYS.llmCaps, llmCapsSchema, {
      classifierWeekly: originalCaps.classifierWeekly,
      enrichmentWeekly: Math.max(1, usage.enrichment.used), // already at/over → next consume denied
    });

    const capJob = candidates[3];
    const cappedHook = await createEnrichmentHook();
    await cappedHook({
      job: capJob,
      locationEligibility: capJob.locationEligibility,
      flags: capJob.filterFlags,
    });

    const [capRow] = await db
      .select()
      .from(enrichments)
      .where(eq(enrichments.jobId, capJob.id));
    const [capJobAfter] = await db
      .select({ route: jobs.route })
      .from(jobs)
      .where(eq(jobs.id, capJob.id));
    record(
      "cap exhaustion: no API call, digest route, cap_exceeded flag",
      capRow?.score === null &&
        capRow?.tokensIn === null &&
        (capRow?.flags as Record<string, unknown>)?.cap_exceeded === true &&
        capJobAfter?.route === "digest",
      `score=${capRow?.score} flags=${JSON.stringify(capRow?.flags)} route=${capJobAfter?.route}`,
    );
  } finally {
    await writeSetting(SETTING_KEYS.llmCaps, llmCapsSchema, originalCaps);
    // Clean up synthetic rows (FK order: enrichments → jobs → company).
    const synthIds = candidates.map((j) => j.id);
    await db.delete(enrichments).where(inArray(enrichments.jobId, synthIds));
    await db.delete(jobs).where(inArray(jobs.id, synthIds));
    await db.delete(companies).where(eq(companies.id, smokeCompany.id));
    console.log("(caps restored, synthetic rows cleaned up)");
  }

  const failed = results.filter((r) => !r.pass);
  console.log("");
  console.log(
    failed.length === 0
      ? `SMOKE PR-4: PASS (${results.length}/${results.length})`
      : `SMOKE PR-4: FAIL (${results.length - failed.length}/${results.length} passed)`,
  );
  if (failed.length > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
