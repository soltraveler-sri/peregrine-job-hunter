import { config } from "dotenv";
config({ path: [".env.local", ".env"] });

/**
 * PR-2 smoke loop — live, end to end:
 *   A. For 2 boards per ATS (6 total): fetch live, normalize end-to-end
 *      (rules + real Haiku classifier where needed; budget ≤ 15 calls),
 *      print company | title | workplaceType | eligibility | method.
 *      PASS: all adapters return ≥1 job, zero Zod failures, classifier on
 *      <40% of jobs, classifier calls ≤ 15.
 *   B. Resolver smoke: direct greenhouse URL, direct lever URL, plain
 *      careers page, nonsense URL → 3 resolutions + 1 clean failure.
 */

type Assertion = { name: string; pass: boolean; detail?: string };
const results: Assertion[] = [];

function record(name: string, pass: boolean, detail?: string) {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

const SMOKE_BOARDS: Array<{ ats: "greenhouse" | "lever" | "ashby"; slug: string; name: string }> = [
  { ats: "greenhouse", slug: "stripe", name: "Stripe" },
  { ats: "greenhouse", slug: "gitlab", name: "GitLab" },
  { ats: "lever", slug: "palantir", name: "Palantir" },
  { ats: "lever", slug: "mistral", name: "Mistral" },
  { ats: "ashby", slug: "ramp", name: "Ramp" },
  { ats: "ashby", slug: "linear", name: "Linear" },
];

const SAMPLE_PER_BOARD = 25;
const CLASSIFIER_RUN_BUDGET = 15;

async function main() {
  const { getAdapter } = await import("@/adapters/index");
  const { canonicalJobPostingDraftSchema } = await import("@/core/types");
  const { getFilterPolicy } = await import("@/core/settings");
  const { normalizeJob } = await import("@/core/normalize");
  const { createClassifier } = await import("@/llm/classifier");

  const policy = await getFilterPolicy();
  const { classify, stats } = createClassifier();

  // Local per-run budget on top of the DB-backed daily cap.
  let budgetUsed = 0;
  const budgetedClassify: typeof classify = async (input) => {
    if (budgetUsed >= CLASSIFIER_RUN_BUDGET) return null;
    budgetUsed += 1;
    return classify(input);
  };

  let totalJobs = 0;
  let zodFailures = 0;
  let classifierUsed = 0;
  const adapterJobCounts: Record<string, number> = {};
  const rows: string[] = [];

  for (const board of SMOKE_BOARDS) {
    const adapter = getAdapter(board.ats);
    if (!adapter) throw new Error(`no adapter for ${board.ats}`);
    const company = {
      id: "00000000-0000-0000-0000-000000000000",
      name: board.name,
      atsSlug: board.slug,
    } as Parameters<typeof adapter.fetchPostings>[0];

    const postings = (await adapter.fetchPostings(company)).slice(0, SAMPLE_PER_BOARD);
    adapterJobCounts[board.ats] = (adapterJobCounts[board.ats] ?? 0) + postings.length;

    for (const raw of postings) {
      totalJobs += 1;
      try {
        const draft = canonicalJobPostingDraftSchema.parse(adapter.normalize(raw, company));
        const outcome = await normalizeJob(draft, policy, budgetedClassify);
        if (outcome.classifierUsed) classifierUsed += 1;
        rows.push(
          [
            board.name.padEnd(10),
            draft.title.slice(0, 42).padEnd(44),
            outcome.workplaceType.padEnd(8),
            outcome.locationEligibility.padEnd(17),
            outcome.method,
          ].join(" | "),
        );
      } catch (error) {
        zodFailures += 1;
        console.error(`ZOD FAIL ${board.name}: ${error instanceof Error ? error.message.slice(0, 200) : error}`);
      }
    }
  }

  console.log("\ncompany    | title                                        | wp       | eligibility       | method");
  console.log("-".repeat(110));
  for (const row of rows) console.log(row);
  console.log("");

  record(
    "all three adapters return ≥1 job",
    Object.values(adapterJobCounts).every((n) => n >= 1) &&
      Object.keys(adapterJobCounts).length === 3,
    JSON.stringify(adapterJobCounts),
  );
  record("zero Zod failures", zodFailures === 0, `${zodFailures} failures over ${totalJobs} jobs`);
  const pct = totalJobs ? (100 * classifierUsed) / totalJobs : 0;
  record(
    "classifier used on <40% of jobs",
    pct < 40,
    `${classifierUsed}/${totalJobs} (${pct.toFixed(1)}%)`,
  );
  record(
    `classifier calls ≤ ${CLASSIFIER_RUN_BUDGET}`,
    stats.calls <= CLASSIFIER_RUN_BUDGET,
    `calls=${stats.calls} capExceeded=${stats.capExceeded} failures=${stats.failures} tokens=${stats.tokensIn}in/${stats.tokensOut}out`,
  );

  // --- B. Resolver smoke -------------------------------------------------
  const { resolveAts } = await import("@/adapters/resolver");

  const direct1 = await resolveAts({ careersUrl: "https://boards.greenhouse.io/stripe" });
  record(
    "resolver: direct greenhouse URL",
    direct1?.atsType === "greenhouse" && direct1.atsSlug === "stripe" && direct1.method === "direct_url",
    JSON.stringify(direct1),
  );

  const direct2 = await resolveAts({ careersUrl: "https://jobs.lever.co/mistral" });
  record(
    "resolver: direct lever URL",
    direct2?.atsType === "lever" && direct2.atsSlug === "mistral" && direct2.method === "direct_url",
    JSON.stringify(direct2),
  );

  const page = await resolveAts({ name: "Linear", careersUrl: "https://linear.app/careers" });
  record(
    "resolver: plain careers page",
    page?.atsType === "ashby" && page.atsSlug.toLowerCase() === "linear",
    JSON.stringify(page),
  );

  const nonsense = await resolveAts({
    name: "Definitely Not A Real Company XYZQ",
    careersUrl: "https://example.com/careers",
  });
  record("resolver: nonsense URL fails cleanly", nonsense === null, JSON.stringify(nonsense));

  const failed = results.filter((r) => !r.pass);
  console.log("");
  console.log(
    failed.length === 0
      ? `SMOKE PR-2: PASS (${results.length}/${results.length})`
      : `SMOKE PR-2: FAIL (${results.length - failed.length}/${results.length} passed)`,
  );
  if (failed.length > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
