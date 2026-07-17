import { config } from "dotenv";
config({ path: [".env.local", ".env"] });

import { spawn, type ChildProcess } from "node:child_process";

/**
 * PR-6 smoke loop — Playwright against a real `next start` build + the real
 * database:
 *   1. unauthenticated /intercepts redirects to /login; login works
 *   2. add a company by careers URL → resolver succeeds → row appears
 *   3. trigger /api/poll → the company is polled, jobs appear
 *   4. open a job from the inbox → mark applied → status persists on reload
 *   5. edit a policy value in settings → pipeline reads it (routing outcome
 *      flips for a fixture job) → revert via the UI
 * Synthetic data (the added company + its jobs) is cleaned up at the end.
 */

const PORT = 3210;
const BASE = `http://localhost:${PORT}`;
const SMOKE_COMPANY = { name: "SmokeP6 Notion", url: "https://jobs.ashbyhq.com/notion" };

type Assertion = { name: string; pass: boolean; detail?: string };
const results: Assertion[] = [];

function record(name: string, pass: boolean, detail?: string) {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

async function waitForServer(timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const response = await fetch(`${BASE}/login`, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) throw new Error("next start did not come up in time");
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

async function main() {
  const { chromium } = await import("playwright");
  const { eq, inArray, like } = await import("drizzle-orm");
  const { getDb } = await import("@/db/client");
  const { companies, enrichments, jobs, notifications } = await import("@/db/schema");
  const { getFilterPolicy } = await import("@/core/settings");
  const { computeRoute } = await import("@/core/routing");
  const { requireEnv } = await import("@/env");

  const db = getDb();
  const password = requireEnv("DASHBOARD_PASSWORD");
  const cronSecret = requireEnv("CRON_SECRET");

  // Pre-clean any residue from an earlier aborted run.
  const cleanup = async () => {
    const residue = await db
      .select({ id: companies.id })
      .from(companies)
      .where(like(companies.name, "SmokeP6%"));
    if (residue.length > 0) {
      const ids = residue.map((r) => r.id);
      const jobRows = await db
        .select({ id: jobs.id })
        .from(jobs)
        .where(inArray(jobs.companyId, ids));
      const jobIds = jobRows.map((r) => r.id);
      if (jobIds.length > 0) {
        await db.delete(notifications).where(inArray(notifications.jobId, jobIds));
        await db.delete(enrichments).where(inArray(enrichments.jobId, jobIds));
        await db.delete(jobs).where(inArray(jobs.companyId, ids));
      }
      await db.delete(companies).where(inArray(companies.id, ids));
    }
  };
  await cleanup();

  console.log("starting next start…");
  const server: ChildProcess = spawn("npx", ["next", "start", "-p", String(PORT)], {
    stdio: "ignore",
    detached: false,
    env: process.env,
  });

  const browser = await chromium.launch();
  const page = await (await browser.newContext()).newPage();

  try {
    await waitForServer(60_000);

    // -- 1. gate + login
    await page.goto(`${BASE}/intercepts`);
    const redirected = page.url().includes("/login");
    await page.fill("#password", password);
    await page.click("button[type=submit]");
    await page.waitForURL("**/intercepts**", { timeout: 15_000 });
    record("gate: /intercepts redirects to /login; login lands on inbox", redirected, page.url());

    // -- 2. add company via resolver
    await page.goto(`${BASE}/watchlist`);
    await page.fill('input[name="name"]', SMOKE_COMPANY.name);
    await page.fill('input[name="careersUrl"]', SMOKE_COMPANY.url);
    await page.click('form[action] button:has-text("Resolve")');
    await page.waitForURL("**/watchlist?added=**", { timeout: 30_000 });
    const resolvedNotice = await page.locator("text=resolved → ashby:notion").count();
    const rowVisible = await page.locator(`text=${SMOKE_COMPANY.name}`).count();
    record(
      "add company: resolver detected ashby/notion, row present",
      resolvedNotice > 0 && rowVisible > 0,
      decodeURIComponent(page.url().split("?")[1] ?? ""),
    );

    // -- 3. poll → company polled, jobs appear
    const pollResponse = await fetch(`${BASE}/api/poll?force=1`, {
      headers: { authorization: `Bearer ${cronSecret}` },
    });
    const pollBody = await pollResponse.json();
    const [smokeCo] = await db
      .select()
      .from(companies)
      .where(eq(companies.name, SMOKE_COMPANY.name));
    const jobCount = await db
      .select({ id: jobs.id, title: jobs.title })
      .from(jobs)
      .where(eq(jobs.companyId, smokeCo.id));
    await page.reload();
    const lastSuccessShown = await page
      .locator(`form:has-text("${SMOKE_COMPANY.name}") >> text=/ago/`)
      .count();
    record(
      "poll: company polled, jobs ingested, watchlist shows last success",
      pollResponse.status === 200 && smokeCo.lastSuccessAt !== null && jobCount.length > 0 && lastSuccessShown > 0,
      `pollStatus=${pollResponse.status} polled=${pollBody.companiesPolled} jobs=${jobCount.length}`,
    );

    // -- 4. open job from inbox → mark applied → persists
    await page.goto(`${BASE}/intercepts?status=all&company=SmokeP6`);
    await page.locator('a[href^="/jobs/"]').first().click();
    await page.waitForURL("**/jobs/**", { timeout: 15_000 });
    const jobUrl = page.url();
    await page.click('button:has-text("applied")');
    await page.waitForURL("**?updated=applied**", { timeout: 15_000 });
    await page.goto(jobUrl.split("?")[0]); // fresh load, no params
    const persisted = await page.locator('button:has-text("✓ applied")').count();
    const jobId = jobUrl.split("/jobs/")[1].split("?")[0];
    const [jobRow] = await db.select({ status: jobs.status }).from(jobs).where(eq(jobs.id, jobId));
    record(
      "triage: marked applied via UI, persisted in DB and on reload",
      persisted > 0 && jobRow?.status === "applied",
      `db=${jobRow?.status}`,
    );

    // -- 5. settings edit → pipeline reads it
    const before = await getFilterPolicy();
    const beforeRoute = computeRoute(4, "eligible", before);
    await page.goto(`${BASE}/settings`);
    const edited = JSON.parse(JSON.stringify(before));
    edited.routing.digestMin = 5;
    await page.fill('textarea[name="policy"]', JSON.stringify(edited, null, 2));
    await page.click('button:has-text("Validate & save")');
    await page.waitForURL("**?saved=policy**", { timeout: 15_000 });
    const after = await getFilterPolicy();
    const afterRoute = computeRoute(4, "eligible", after);
    record(
      "settings: digestMin 4→5 saved via UI; pipeline routing flips for score-4 job",
      after.routing.digestMin === 5 && beforeRoute === "digest" && afterRoute === "none",
      `route(score=4): ${beforeRoute} → ${afterRoute}`,
    );

    // revert via the UI (also re-tests the save path)
    await page.fill('textarea[name="policy"]', JSON.stringify(before, null, 2));
    await page.click('button:has-text("Validate & save")');
    await page.waitForURL("**?saved=policy**", { timeout: 15_000 });
    const reverted = await getFilterPolicy();
    record("settings: reverted to original policy", reverted.routing.digestMin === before.routing.digestMin);

    // -- bonus: invalid policy rejected with inline error
    await page.fill('textarea[name="policy"]', "{ not json");
    await page.click('button:has-text("Validate & save")');
    await page.waitForURL("**policyError=**", { timeout: 15_000 });
    const errorShown = await page.locator("text=not valid JSON").count();
    record("settings: invalid JSON rejected with inline error", errorShown > 0);
  } finally {
    await browser.close();
    server.kill("SIGTERM");
    await cleanup();
    console.log("(server stopped, synthetic company + jobs cleaned up)");
  }

  const failed = results.filter((r) => !r.pass);
  console.log("");
  console.log(
    failed.length === 0
      ? `SMOKE PR-6: PASS (${results.length}/${results.length})`
      : `SMOKE PR-6: FAIL (${results.length - failed.length}/${results.length} passed)`,
  );
  if (failed.length > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
