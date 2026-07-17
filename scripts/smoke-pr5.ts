import { config } from "dotenv";
config({ path: [".env.local", ".env"] });

/**
 * PR-5 smoke loop — live, posts real messages to the operator's Slack
 * channel (that's the point):
 *   1. synthetic enriched job force-routed instant → real webhook 200 +
 *      notifications row with sentAt
 *   2. same send again → "deduped", no second message, still one row
 *   3. 3 jobs queued for digest → /api/digest → one combined message,
 *      statuses flip to digested
 *   4. digest again → empty, no message
 * All synthetic rows are cleaned up at the end.
 */

type Assertion = { name: string; pass: boolean; detail?: string };
const results: Assertion[] = [];

function record(name: string, pass: boolean, detail?: string) {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

async function main() {
  const { createHash } = await import("node:crypto");
  const { and, eq, inArray } = await import("drizzle-orm");
  const { getDb } = await import("@/db/client");
  const { companies, enrichments, jobs, notifications } = await import("@/db/schema");
  const { sendInstantAlert } = await import("@/notify/slack");
  const { GET: digestRoute } = await import("@/app/api/digest/route");
  const { requireEnv } = await import("@/env");

  requireEnv("SLACK_WEBHOOK_URL"); // fail fast with a clear message
  const db = getDb();

  const [smokeCompany] = await db
    .insert(companies)
    .values({
      name: "Smoke Notify Co",
      careersUrl: "https://example.com/smoke-pr5",
      atsType: "ashby",
      atsSlug: "smoke-pr5",
      tier: "A",
      stage: "seed",
      status: "paused",
    })
    .returning();

  const makeJob = (n: number, title: string, route: "instant" | "digest") => ({
    fingerprint: createHash("sha256").update(`smoke-pr5|${smokeCompany.id}|${n}`).digest("hex"),
    companyId: smokeCompany.id,
    source: "ashby",
    title,
    locations: ["Remote - US"],
    workplaceType: "remote" as const,
    locationEligibility: "eligible" as const,
    employmentType: "full_time" as const,
    descriptionHtml: "<p>Smoke test posting (PR-5) — safe to ignore.</p>",
    applyUrl: `https://example.com/smoke-pr5/jobs/${n}`,
    filterOutcome: "passed" as const,
    route,
    raw: { smoke: "pr5" },
  });

  const inserted = await db
    .insert(jobs)
    .values([
      makeJob(1, "[SMOKE] Founding Product Manager", "instant"),
      makeJob(2, "[SMOKE] Product Manager, Platform", "digest"),
      makeJob(3, "[SMOKE] Associate Product Manager", "digest"),
      makeJob(4, "[SMOKE] Product Owner", "digest"),
    ])
    .returning();
  const [instantJob, ...digestJobs] = inserted;

  await db.insert(enrichments).values([
    {
      jobId: instantJob.id,
      score: 9,
      rationale:
        "Smoke test: forced instant route — this message verifies the live alert path.",
      flags: {},
      model: "smoke",
      tokensIn: 1,
      tokensOut: 1,
    },
    {
      jobId: digestJobs[0].id,
      score: 6,
      rationale: "Smoke digest A.",
      flags: {},
      model: "smoke",
    },
    {
      jobId: digestJobs[1].id,
      score: 5,
      rationale: "Smoke digest B.",
      flags: {},
      model: "smoke",
    },
    {
      jobId: digestJobs[2].id,
      score: null,
      rationale: null,
      flags: { cap_exceeded: true },
      model: null,
    },
  ]);

  try {
    // -- 1. instant send
    const first = await sendInstantAlert(instantJob);
    const [row] = await db
      .select()
      .from(notifications)
      .where(and(eq(notifications.jobId, instantJob.id), eq(notifications.type, "instant")));
    const [jobAfter] = await db
      .select({ status: jobs.status })
      .from(jobs)
      .where(eq(jobs.id, instantJob.id));
    record(
      "instant alert: webhook 200, notifications row sent, status alerted",
      first === "sent" && row?.sentAt !== null && jobAfter?.status === "alerted",
      `outcome=${first} sentAt=${row?.sentAt?.toISOString()} status=${jobAfter?.status}`,
    );

    // -- 2. dedup proof
    const second = await sendInstantAlert(instantJob);
    const rows = await db
      .select({ id: notifications.id })
      .from(notifications)
      .where(and(eq(notifications.jobId, instantJob.id), eq(notifications.type, "instant")));
    record(
      "resend: deduped, no second message, single row",
      second === "deduped" && rows.length === 1,
      `outcome=${second} rows=${rows.length}`,
    );

    // -- 3. digest
    const secret = requireEnv("CRON_SECRET");
    const callDigest = async () => {
      const response = await digestRoute(
        new Request("http://smoke.local/api/digest", {
          headers: { authorization: `Bearer ${secret}` },
        }),
      );
      return { status: response.status, body: await response.json() };
    };

    const digest1 = await callDigest();
    const digestStatuses = await db
      .select({ id: jobs.id, status: jobs.status })
      .from(jobs)
      .where(
        inArray(
          jobs.id,
          digestJobs.map((j) => j.id),
        ),
      );
    record(
      "digest: one combined message, 3 jobs flipped to digested",
      digest1.status === 200 &&
        digest1.body.sent >= 3 &&
        digest1.body.webhookStatus === 200 &&
        digestStatuses.every((j) => j.status === "digested"),
      `sent=${digest1.body.sent} webhook=${digest1.body.webhookStatus} statuses=${digestStatuses.map((j) => j.status).join(",")}`,
    );

    // -- 4. empty digest → silence
    const digest2 = await callDigest();
    record(
      "second digest: empty, nothing sent",
      digest2.status === 200 && digest2.body.sent === 0 && digest2.body.skipped === "empty",
      JSON.stringify(digest2.body),
    );
  } finally {
    const ids = inserted.map((j) => j.id);
    await db.delete(notifications).where(inArray(notifications.jobId, ids));
    await db.delete(enrichments).where(inArray(enrichments.jobId, ids));
    await db.delete(jobs).where(inArray(jobs.id, ids));
    await db.delete(companies).where(eq(companies.id, smokeCompany.id));
    console.log("(synthetic rows cleaned up — the two Slack messages remain in the channel)");
  }

  const failed = results.filter((r) => !r.pass);
  console.log("");
  console.log(
    failed.length === 0
      ? `SMOKE PR-5: PASS (${results.length}/${results.length})`
      : `SMOKE PR-5: FAIL (${results.length - failed.length}/${results.length} passed)`,
  );
  if (failed.length > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
