import { config } from "dotenv";
config({ path: [".env.local", ".env"] });

import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";

/**
 * V2-3 smoke — Playwright against a real `next start` build + the real DB
 * (DESIGN-V2 §7). Synthetic discovered companies + inbox jobs are seeded
 * directly (the UI cannot create discovered companies) and cleaned up.
 *
 *   1. Discovered panel renders the feed-surfaced prospects
 *   2. Promote runs the resolver → company becomes active (origin stays discovered)
 *   3. Dismiss removes a prospect (status ignored → off every surface)
 *   4. Inbox origin filter (boards | feeds) narrows by jobs.source
 *   5. Ops shows the feed-source row
 *
 * Seeded jobs are deliberately NOT backfill candidates (route set, or
 * filterOutcome ≠ passed) so the live prod cron's backfill never enriches or
 * alerts on them during the run.
 */

const PORT = 3211;
const BASE = `http://localhost:${PORT}`;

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
  const { eq, inArray, like, or } = await import("drizzle-orm");
  const { getDb } = await import("@/db/client");
  const { companies, enrichments, jobs, notifications } = await import("@/db/schema");
  const { requireEnv } = await import("@/env");

  const db = getDb();
  const password = requireEnv("DASHBOARD_PASSWORD");

  const cleanup = async () => {
    const residue = await db
      .select({ id: companies.id })
      .from(companies)
      .where(or(like(companies.name, "SmokeV23%"), eq(companies.discoveredVia, "smoke-v23")));
    const ids = residue.map((r) => r.id);
    if (ids.length === 0) return;
    const jobRows = await db.select({ id: jobs.id }).from(jobs).where(inArray(jobs.companyId, ids));
    const jobIds = jobRows.map((r) => r.id);
    if (jobIds.length > 0) {
      await db.delete(notifications).where(inArray(notifications.jobId, jobIds));
      await db.delete(enrichments).where(inArray(enrichments.jobId, jobIds));
      await db.delete(jobs).where(inArray(jobs.id, jobIds));
    }
    await db.delete(companies).where(inArray(companies.id, ids));
  };
  await cleanup();

  // -- seed discovered prospects + inbox jobs directly --------------------
  const now = new Date();
  const fp = (s: string) => createHash("sha256").update(`smoke-v23|${s}`).digest("hex");

  const [promoteCo] = await db
    .insert(companies)
    .values({
      name: "SmokeV23 Promote Co",
      careersUrl: "https://jobs.lever.co/smokev23promote", // lever URL → resolver detects via regex (no network)
      atsType: "unknown",
      status: "discovered",
      origin: "discovered",
      discoveredVia: "smoke-v23",
      firstDiscoveredAt: now,
    })
    .returning();
  await db.insert(companies).values({
    name: "SmokeV23 Dismiss Co",
    careersUrl: "https://example.com/smokev23dismiss",
    atsType: "unknown",
    status: "discovered",
    origin: "discovered",
    discoveredVia: "smoke-v23",
    firstDiscoveredAt: new Date(now.getTime() - 60_000),
  });
  // A fitting (passed) job for the promote co so the panel shows a count +
  // newest title. route='digest' (already routed) → NOT a backfill candidate.
  await db.insert(jobs).values({
    fingerprint: fp("promote-fitting"),
    companyId: promoteCo.id,
    source: "theirstack",
    title: "SmokeV23 Founding Product Manager",
    locations: ["Remote - US"],
    workplaceType: "remote",
    locationEligibility: "eligible",
    employmentType: "full_time",
    descriptionHtml: "<p>fitting role</p>",
    applyUrl: "https://jobs.lever.co/smokev23promote/aaa",
    filterOutcome: "passed",
    route: "digest",
    raw: { smoke: "v2-3" },
  });

  // Inbox origin-filter fixtures on a separate paused company. filterOutcome
  // left null (not 'passed') + eligibility eligible → not a backfill candidate.
  const [inboxCo] = await db
    .insert(companies)
    .values({
      name: "SmokeV23 Inbox Co",
      careersUrl: "https://example.com/smokev23inbox",
      atsType: "greenhouse",
      atsSlug: "smokev23inbox",
      status: "paused",
      origin: "watchlist",
    })
    .returning();
  await db.insert(jobs).values([
    {
      fingerprint: fp("feed-role"),
      companyId: inboxCo.id,
      source: "theirstack", // a feed source id
      title: "SmokeV23 Feed Role",
      locations: ["Remote - US"],
      workplaceType: "remote",
      locationEligibility: "eligible",
      employmentType: "full_time",
      applyUrl: "https://jobs.lever.co/smokev23inbox/feed",
      status: "new",
      raw: { smoke: "v2-3" },
    },
    {
      fingerprint: fp("board-role"),
      companyId: inboxCo.id,
      source: "greenhouse", // a board source id
      title: "SmokeV23 Board Role",
      locations: ["Remote - US"],
      workplaceType: "remote",
      locationEligibility: "eligible",
      employmentType: "full_time",
      applyUrl: "https://boards.greenhouse.io/smokev23inbox/board",
      status: "new",
      raw: { smoke: "v2-3" },
    },
  ]);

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

    // -- login
    await page.goto(`${BASE}/login`);
    await page.fill("#password", password);
    await page.click("button[type=submit]");
    await page.waitForURL("**/intercepts**", { timeout: 15_000 });

    // -- 1. Discovered panel renders both prospects
    await page.goto(`${BASE}/watchlist`);
    const panelLabel = await page.locator("text=Discovered").count();
    const promoteVisible = await page.locator("text=SmokeV23 Promote Co").count();
    const dismissVisible = await page.locator("text=SmokeV23 Dismiss Co").count();
    record(
      "discovered panel renders feed-surfaced prospects",
      panelLabel > 0 && promoteVisible > 0 && dismissVisible > 0,
      `panel=${panelLabel} promote=${promoteVisible} dismiss=${dismissVisible}`,
    );

    // -- 2. Promote → resolver → active (origin stays discovered)
    await page.locator('li:has-text("SmokeV23 Promote Co") button:has-text("Promote")').click();
    await page.waitForURL("**/watchlist?promoted=**", { timeout: 30_000 });
    const [promoted] = await db
      .select({ status: companies.status, origin: companies.origin, ats: companies.atsType })
      .from(companies)
      .where(eq(companies.id, promoteCo.id));
    record(
      "promote: resolver ran, company active, origin still discovered",
      promoted?.status === "active" && promoted?.origin === "discovered",
      `status=${promoted?.status} origin=${promoted?.origin} ats=${promoted?.ats}`,
    );

    // -- 3. Dismiss → ignored → off every surface
    await page.locator('li:has-text("SmokeV23 Dismiss Co") button:has-text("Dismiss")').click();
    await page.waitForURL("**/watchlist?dismissed=**", { timeout: 15_000 });
    const [dismissed] = await db
      .select({ status: companies.status })
      .from(companies)
      .where(eq(companies.name, "SmokeV23 Dismiss Co"));
    await page.goto(`${BASE}/watchlist`);
    const dismissStillShown = await page.locator("text=SmokeV23 Dismiss Co").count();
    const promotedNowListed = await page.locator("text=SmokeV23 Promote Co").count();
    record(
      "dismiss: prospect → ignored, gone from the page; promoted co now on the watchlist",
      dismissed?.status === "ignored" && dismissStillShown === 0 && promotedNowListed > 0,
      `dbStatus=${dismissed?.status} dismissShown=${dismissStillShown} promotedListed=${promotedNowListed}`,
    );

    // -- 4. Inbox origin filter narrows by source
    await page.goto(`${BASE}/intercepts?origin=feeds&company=SmokeV23&status=all`);
    const feedsView = {
      feed: await page.locator("text=SmokeV23 Feed Role").count(),
      board: await page.locator("text=SmokeV23 Board Role").count(),
    };
    await page.goto(`${BASE}/intercepts?origin=boards&company=SmokeV23&status=all`);
    const boardsView = {
      feed: await page.locator("text=SmokeV23 Feed Role").count(),
      board: await page.locator("text=SmokeV23 Board Role").count(),
    };
    record(
      "inbox origin filter: feeds shows only feed-sourced, boards shows only board-sourced",
      feedsView.feed > 0 && feedsView.board === 0 && boardsView.board > 0 && boardsView.feed === 0,
      `feeds[feed=${feedsView.feed} board=${feedsView.board}] boards[feed=${boardsView.feed} board=${boardsView.board}]`,
    );

    // -- 5. Ops shows the feed-source row
    await page.goto(`${BASE}/ops`);
    const feedPanel = await page.locator("text=Feed sources").count();
    const theirstackRow = await page.locator("text=theirstack").count();
    record(
      "ops feed-sources panel shows the theirstack source",
      feedPanel > 0 && theirstackRow > 0,
      `panel=${feedPanel} theirstack=${theirstackRow}`,
    );
  } finally {
    await browser.close();
    server.kill("SIGTERM");
    await cleanup();
    console.log("(server stopped, synthetic rows cleaned up)");
  }

  const failed = results.filter((r) => !r.pass);
  console.log("");
  console.log(
    failed.length === 0
      ? `SMOKE V2-3: PASS (${results.length}/${results.length})`
      : `SMOKE V2-3: FAIL (${results.length - failed.length}/${results.length} passed)`,
  );
  if (failed.length > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
