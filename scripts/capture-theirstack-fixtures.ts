import { config } from "dotenv";
config({ path: [".env.local", ".env"] });

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { USER_AGENT } from "@/adapters/http";

/**
 * V2-2 Step 0 — capture a live TheirStack search response as a fixture
 * (fixtures-first; the live response wins over DESIGN-V2 §8 assumptions).
 *
 * Skips cleanly with a clear message when THEIRSTACK_API_KEY is absent — the
 * key is an explicit operator decision (the $59/mo tier; trial credits only
 * for capture). Once captured, point src/adapters/theirstack.test.ts at the
 * fixture and reconcile any field-name discrepancies in theirstack.ts.
 */

const MAX_POSTINGS = 25;

async function main() {
  const apiKey = process.env.THEIRSTACK_API_KEY;
  if (!apiKey) {
    console.log("SKIP: THEIRSTACK_API_KEY not set — cannot capture live fixtures.");
    console.log(
      "      Provision a key (trial credits), then re-run `npm run capture:theirstack`.",
    );
    return;
  }

  const { THEIRSTACK_SEARCH_URL } = await import("@/adapters/theirstack");

  // Mirror the adapter's first-run query: PM titles, US, last 2 days.
  const body = {
    page: 0,
    limit: MAX_POSTINGS,
    order_by: [{ field: "date_posted", desc: true }],
    job_title_or: ["product manager", "associate product manager", "product owner"],
    job_country_code_or: ["US"],
    posted_at_max_age_days: 2,
  };

  const response = await fetch(THEIRSTACK_SEARCH_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": USER_AGENT,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    console.error(
      `FAIL theirstack search — HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`,
    );
    process.exit(1);
  }

  const data = (await response.json()) as Record<string, unknown>;
  const path = join("fixtures", "theirstack", "search.json");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data, null, 1) + "\n");

  const arr = (data.data ?? data.results ?? data.jobs) as unknown[] | undefined;
  console.log(
    `ok   theirstack/search.json — ${Array.isArray(arr) ? arr.length : "?"} postings`,
  );
  console.log(
    "Next: verify field names (job_title, url, company_object, date_posted) against this capture.",
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
