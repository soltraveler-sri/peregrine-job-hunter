import { config } from "dotenv";
config({ path: [".env.local", ".env"] });

import { readFileSync } from "node:fs";

/**
 * Prompt-quality harness (PR-4): run REAL enrichment over hand-picked real
 * jobs from the committed fixtures — obviously-great fits, plausible fits,
 * and clear non-fits given the operator profile — and print score +
 * rationale + config for human review. No score assertions: this is the
 * judgment surface the operator tunes the profile/prompt against.
 *
 * Spends real Sonnet calls (~9), counted against the daily enrichment cap.
 */

const PICKS: Array<{ ats: string; slug: string; pattern: RegExp; kind: string }> = [
  { ats: "ashby", slug: "linear", pattern: /^Product Manager$/, kind: "great fit?" },
  { ats: "ashby", slug: "ramp", pattern: /Technical Program Manager/, kind: "plausible" },
  { ats: "ashby", slug: "notion", pattern: /Product Designer/, kind: "adjacent" },
  { ats: "greenhouse", slug: "gitlab", pattern: /AI Engineer/, kind: "non-fit (eng)" },
  {
    ats: "greenhouse",
    slug: "stripe",
    pattern: /Account Executive, AI Sales$/,
    kind: "non-fit (sales)",
  },
  {
    ats: "greenhouse",
    slug: "cloudflare",
    pattern: /Corporate Finance Manager/,
    kind: "non-fit (finance)",
  },
  {
    ats: "lever",
    slug: "highspot",
    pattern: /Director, Product Design/,
    kind: "senior design",
  },
  {
    ats: "lever",
    slug: "mistral",
    pattern: /Account Executive, Digital Native US/,
    kind: "non-fit (sales, AI co)",
  },
  {
    ats: "lever",
    slug: "palantir",
    pattern: /Backend Software Engineer - Defense/,
    kind: "non-fit (eng)",
  },
];

async function main() {
  const { greenhouseAdapter } = await import("@/adapters/greenhouse");
  const { leverAdapter } = await import("@/adapters/lever");
  const { ashbyAdapter } = await import("@/adapters/ashby");
  const { applyRules } = await import("@/core/normalize");
  const { applyFilter } = await import("@/core/filter");
  const { getFilterPolicy, getLlmModels, getScoringDirectives } =
    await import("@/core/settings");
  const { loadReadyProfile } = await import("@/llm/profile");
  const { enrichJob } = await import("@/llm/enrich");
  const { tryConsume } = await import("@/llm/caps");

  const adapters: Record<string, typeof greenhouseAdapter> = {
    greenhouse: greenhouseAdapter,
    lever: leverAdapter,
    ashby: ashbyAdapter,
  };
  const company = {
    id: "00000000-0000-0000-0000-000000000000",
    name: "",
    atsSlug: "",
  } as Parameters<typeof greenhouseAdapter.normalize>[1];

  const profile = await loadReadyProfile(); // hard-stops if not ready
  const policy = await getFilterPolicy();
  const models = await getLlmModels();
  const scoringDirectives = await getScoringDirectives();

  let totalTokensIn = 0;
  let totalTokensOut = 0;

  for (const pick of PICKS) {
    const data = JSON.parse(readFileSync(`fixtures/${pick.ats}/${pick.slug}.json`, "utf8"));
    const postings: Array<Record<string, unknown>> = pick.ats === "lever" ? data : data.jobs;
    const raw = postings.find((p) => pick.pattern.test(String(p.title ?? p.text ?? "")));
    if (!raw) {
      console.log(`SKIP  ${pick.ats}/${pick.slug} — no posting matches ${pick.pattern}`);
      continue;
    }

    const fixtureCompany = {
      ...company,
      name: pick.slug[0].toUpperCase() + pick.slug.slice(1),
    };
    const draft = adapters[pick.ats].normalize(raw, fixtureCompany);
    const rules = applyRules(draft, policy);
    const filter = applyFilter(
      {
        title: draft.title,
        employmentType: draft.employmentType,
        locationEligibility: rules.locationEligibility,
      },
      policy,
    );

    const consume = await tryConsume("enrichment");
    if (!consume.allowed) {
      console.log(
        `STOP — daily enrichment cap reached (${consume.cap}); rerun tomorrow or raise the cap`,
      );
      process.exit(1);
    }

    const result = await enrichJob({
      job: {
        title: draft.title,
        locations: draft.locations,
        workplaceType: rules.workplaceType,
        locationEligibility: rules.locationEligibility,
        compMin: draft.compMin,
        compMax: draft.compMax,
        compCurrency: draft.compCurrency,
        descriptionHtml: draft.descriptionHtml,
      },
      company: {
        name: fixtureCompany.name,
        tier: "A",
        industryTags: [],
        stage: null,
        notes: null,
      },
      flags: filter.flags,
      profile,
      model: models.enrichment,
      scoringDirectives,
    });
    totalTokensIn += result.tokensIn;
    totalTokensOut += result.tokensOut;

    console.log("─".repeat(100));
    console.log(
      `${pick.kind.toUpperCase().padEnd(22)} ${draft.title} @ ${fixtureCompany.name} [${rules.locationEligibility}${filter.flags.length ? ", " + filter.flags.join("/") : ""}]`,
    );
    if (!result.output) {
      console.log("  ENRICHMENT FAILED (invalid output after retry)");
      continue;
    }
    console.log(`  score:     ${result.output.score}/10`);
    console.log(`  rationale: ${result.output.rationale}`);
    console.log(
      `  extract:   minPmYears=${result.output.minPmYearsRequired} scale=${result.output.companyScale}`,
    );
    if (result.output.flags.length)
      console.log(`  flags:     ${result.output.flags.join(", ")}`);
  }

  console.log("─".repeat(100));
  console.log(`tokens: ${totalTokensIn} in / ${totalTokensOut} out`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
