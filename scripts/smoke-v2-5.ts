import { config } from "dotenv";
config({ path: [".env.local", ".env"] });

/**
 * V2-5 smoke — hiring.cafe FeedAdapter (DESIGN-V2 §8).
 *
 * Reality-checks the live endpoint. If reachable, fetch + normalize ≥1 posting.
 * If gated/unreachable (the observed reality — 401), prints SKIPPED with the
 * reason and still asserts the adapter is SAFELY DORMANT (registered, its
 * feed_sources row disabled, not selected by the feeds phase) — that dormant
 * state is the acceptable outcome. Exits 0 either way. No anti-bot evasion.
 */

type Assertion = { name: string; pass: boolean; detail?: string };
const results: Assertion[] = [];
function record(name: string, pass: boolean, detail?: string) {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

async function main() {
  const { eq } = await import("drizzle-orm");
  const { getDb } = await import("@/db/client");
  const { feedSources } = await import("@/db/schema");
  const { getFeedAdapter, ensureFeedAdaptersRegistered } = await import("@/adapters/index");
  const { hiringcafeAdapter, HIRINGCAFE_SEARCH_URL } = await import("@/adapters/hiringcafe");
  const { selectDueFeedSources, seedHiringCafeFeedSource } = await import("@/core/feeds");
  const { USER_AGENT } = await import("@/adapters/http");

  const db = getDb();
  ensureFeedAdaptersRegistered();

  // -- reality-check the live endpoint (no evasion) ----------------------
  let reachable = false;
  let statusText = "";
  try {
    const res = await fetch(`${HIRINGCAFE_SEARCH_URL}?size=2`, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      signal: AbortSignal.timeout(12_000),
    });
    statusText = `HTTP ${res.status}`;
    reachable = res.ok;
  } catch (error) {
    statusText = `unreachable: ${error instanceof Error ? error.message.slice(0, 80) : error}`;
  }

  if (reachable) {
    const { postings } = await hiringcafeAdapter.fetchNew(
      { titles: ["product manager"], countryCodes: ["US"], remote: true },
      null,
    );
    const posting = postings.length ? hiringcafeAdapter.normalize(postings[0]) : null;
    record(
      "hiring.cafe reachable: fetched + normalized ≥1 posting",
      postings.length >= 1 && !!posting && posting.draft.applyUrl.startsWith("http"),
      `${statusText} fetched=${postings.length}`,
    );
  } else {
    console.log(`SKIP  hiring.cafe live fetch — endpoint gated/unreachable (${statusText}); not evading.`);
  }

  // -- safe-dormancy posture (must hold regardless) ----------------------
  record("adapter registered in the feed registry", getFeedAdapter("hiringcafe") !== null);

  await seedHiringCafeFeedSource();
  const [row] = await db.select().from(feedSources).where(eq(feedSources.kind, "hiringcafe")).limit(1);
  record(
    "feed_sources row present and DISABLED by default (kill-switch)",
    !!row && row.enabled === false && row.intervalMinutes >= 240,
    `enabled=${row?.enabled} interval=${row?.intervalMinutes}m`,
  );

  const due = await selectDueFeedSources(new Date());
  record(
    "disabled hiring.cafe source is NOT selected by the feeds phase",
    !due.some((s) => s.kind === "hiringcafe"),
    `due feeds: ${due.map((s) => s.kind).join(",") || "none"}`,
  );

  const failed = results.filter((r) => !r.pass);
  console.log("");
  console.log(
    failed.length === 0
      ? `SMOKE V2-5: PASS (${results.length}/${results.length})${reachable ? "" : " — adapter dormant (endpoint gated), which is the acceptable outcome"}`
      : `SMOKE V2-5: FAIL (${results.length - failed.length}/${results.length} passed)`,
  );
  if (failed.length > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
