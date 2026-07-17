import { config } from "dotenv";
config({ path: [".env.local", ".env"] });

import { spawn, type ChildProcess } from "node:child_process";

/**
 * Letters + OAuth smoke — Playwright against `next start` + the real DB:
 *   1. Attached-letter viewer: a workspace draft attached to the enriched job
 *      renders in the per-job letter page and can be edited + saved verbatim
 *   2. Slack payload builder includes the Draft-letter deep link into the
 *      Letter Workspace (/letters?job=<id>)
 *   3. OAuth: /api/auth/google without config redirects to login with a
 *      clear error; login page hides the Google button when unconfigured
 * Synthetic rows cleaned up at the end.
 */

const PORT = 3212;
const BASE = `http://localhost:${PORT}`;

type Assertion = { name: string; pass: boolean; detail?: string };
const results: Assertion[] = [];
function record(name: string, pass: boolean, detail?: string) {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

async function waitForServer(timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const r = await fetch(`${BASE}/login`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) return;
    } catch {}
    if (Date.now() > deadline) throw new Error("server did not start");
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function main() {
  const { chromium } = await import("playwright");
  const { createHash } = await import("node:crypto");
  const { eq } = await import("drizzle-orm");
  const { getDb } = await import("@/db/client");
  const { companies, enrichments, jobs, letterDrafts } = await import("@/db/schema");
  const { requireEnv } = await import("@/env");

  const db = getDb();
  const password = requireEnv("DASHBOARD_PASSWORD");

  // Synthetic enriched job with an attached workspace draft.
  const [smokeCo] = await db
    .insert(companies)
    .values({
      name: "SmokeLtr Co",
      careersUrl: "https://example.com/smoke-letters",
      atsType: "ashby",
      atsSlug: "smoke-letters",
      tier: "A",
      status: "paused",
    })
    .returning();
  const [smokeJob] = await db
    .insert(jobs)
    .values({
      fingerprint: createHash("sha256").update(`smoke-letters|${smokeCo.id}`).digest("hex"),
      companyId: smokeCo.id,
      source: "ashby",
      title: "Founding Product Manager",
      locations: ["Remote - US"],
      workplaceType: "remote",
      locationEligibility: "eligible",
      employmentType: "full_time",
      descriptionHtml: "<p>Smoke letters.</p>",
      applyUrl: "https://example.com/smoke-letters/apply",
      filterOutcome: "passed",
      route: "instant",
      raw: { smoke: "letters" },
    })
    .returning();
  await db.insert(enrichments).values({
    jobId: smokeJob.id,
    score: 9,
    rationale: "Smoke letters rationale.",
    flags: {},
    model: "smoke",
  });

  const DRAFT_MARKER = `WORKSPACE-DRAFT-${Date.now()}`;
  await db.insert(letterDrafts).values({
    jobId: smokeJob.id,
    content: `${DRAFT_MARKER} for SmokeLtr Co.`,
    source: "workspace",
    approvedAt: new Date(),
  });

  console.log("starting next start…");
  const server: ChildProcess = spawn("npx", ["next", "start", "-p", String(PORT)], {
    stdio: "ignore",
    env: process.env,
  });
  const browser = await chromium.launch();
  const page = await (await browser.newContext()).newPage();

  try {
    await waitForServer(60_000);

    // login
    await page.goto(`${BASE}/login`);
    const googleHidden = (await page.locator("text=Continue with Google").count()) === 0;
    await page.fill("#password", password);
    await page.click("button[type=submit]");
    await page.waitForURL("**/intercepts**", { timeout: 15_000 });

    // -- 1. attached workspace draft renders and edits persist
    await page.goto(`${BASE}/jobs/${smokeJob.id}/letter`);
    const draftText = await page.locator("#letter-content").inputValue();
    record(
      "letter page renders the attached workspace draft verbatim",
      draftText.includes(DRAFT_MARKER),
      draftText.slice(0, 80),
    );
    await page.fill("#letter-content", "MY-HAND-EDITED-DRAFT");
    await page.click('button:has-text("Save edits")');
    await page.waitForURL("**saved=1**", { timeout: 15_000 });
    const [draftRow] = await db
      .select()
      .from(letterDrafts)
      .where(eq(letterDrafts.jobId, smokeJob.id));
    record("draft edits persist to the slot", draftRow.content === "MY-HAND-EDITED-DRAFT");

    // -- 2. Slack payload includes the Draft letter link into the workspace
    const { buildInstantAlertBlocks } = await import("@/notify/blocks");
    const message = buildInstantAlertBlocks(
      {
        job: { ...smokeJob, firstSeenAt: smokeJob.firstSeenAt },
        companyName: smokeCo.name,
        enrichment: { score: 9, rationale: "r", flags: {} },
      },
      { dashboardBaseUrl: BASE },
    );
    record(
      "Slack alert carries the Draft-letter workspace deep link",
      JSON.stringify(message.blocks).includes(`/letters?job=${smokeJob.id}`),
    );

    // -- 3. oauth unconfigured behavior
    const oauthStart = await fetch(`${BASE}/api/auth/google`, { redirect: "manual" });
    const location = oauthStart.headers.get("location") ?? "";
    record(
      "oauth: unconfigured start redirects to login with clear error; button hidden",
      googleHidden && location.includes("error=oauth_unconfigured"),
      location,
    );
  } finally {
    await browser.close();
    server.kill("SIGTERM");
    // clean synthetic rows
    await db.delete(letterDrafts).where(eq(letterDrafts.jobId, smokeJob.id));
    await db.delete(enrichments).where(eq(enrichments.jobId, smokeJob.id));
    await db.delete(jobs).where(eq(jobs.id, smokeJob.id));
    await db.delete(companies).where(eq(companies.id, smokeCo.id));
    console.log("(server stopped; synthetic rows cleaned)");
  }

  const failed = results.filter((r) => !r.pass);
  console.log("");
  console.log(
    failed.length === 0
      ? `SMOKE LETTERS: PASS (${results.length}/${results.length})`
      : `SMOKE LETTERS: FAIL (${results.length - failed.length}/${results.length} passed)`,
  );
  if (failed.length > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
