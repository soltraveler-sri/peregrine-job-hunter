import { config } from "dotenv";
config({ path: [".env.local", ".env"], quiet: true });

/**
 * Run one poll now, in this process (no server needed), and print a summary.
 *
 *   npm run poll:once -- --dry-run [--companies 5|all] [--json]
 *       Read-only estimate: fetches up to N due watchlist boards (default 5;
 *       `all` previews every due company), runs the deterministic title,
 *       freshness, blocklist, location and employment-type rules under the
 *       same per-company filter policy a real poll uses, and reports about how
 *       many postings would reach the scorer. No database writes, no model
 *       calls, so a location the rules cannot settle is counted as the rules
 *       read it (a real poll may ask the classifier); the duplicate and body
 *       checks run only in a real poll. Feeds are not fetched (paid feeds
 *       spend credits).
 *
 *   npm run poll:once [-- --max-scores 5] [--max-classify 20] [--no-score] [--json]
 *       A real poll, the same one the scheduler runs (the poll-window setting
 *       is ignored). --max-scores bounds the scoring calls of this run; jobs
 *       past it stay unscored and a later poll scores them. --no-score ingests
 *       and filters without any model call.
 */

import { hasFlag, intOption, parseArgs, stringOption } from "@/cli/args";
import { budgetedClassify, budgetedEnrich, formatPollSummary, newBudget } from "@/cli/poll-once";

interface PreviewRow {
  company: string;
  error?: string;
  seen: number;
  new: number;
  titleRejected: number;
  stale: number;
  blocked: number;
  otherFiltered: number;
  wouldScore: number;
  sample: string[];
}

async function dryRun(companyLimit: number | "all", json: boolean): Promise<number> {
  const { inArray } = await import("drizzle-orm");
  const { getDb } = await import("@/db/client");
  const { jobs } = await import("@/db/schema");
  const { ensureAdaptersRegistered, getAdapter } = await import("@/adapters/index");
  const { companyFilterPolicy, selectDueCompanies } = await import("@/core/pipeline");
  const { getCompanyBlocklist, getFilterPolicy, getFreshnessPolicy } = await import("@/core/settings");
  const { blockedCompanyReason } = await import("@/core/identity");
  const { canonicalJobPostingDraftSchema } = await import("@/core/types");
  const { fingerprintDraft } = await import("@/core/fingerprint");
  const { titlePrescreen, applyFilter } = await import("@/core/filter");
  const { classifyJobFreshness } = await import("@/core/freshness");
  const { applyRules } = await import("@/core/normalize");

  ensureAdaptersRegistered();
  const now = new Date();
  const policy = await getFilterPolicy();
  const freshnessPolicy = await getFreshnessPolicy();
  const blocklist = await getCompanyBlocklist();
  const due = await selectDueCompanies(now);
  const picked = companyLimit === "all" ? due : due.slice(0, companyLimit);
  const rows: PreviewRow[] = [];

  for (const company of picked) {
    const row: PreviewRow = { company: company.name, seen: 0, new: 0, titleRejected: 0, stale: 0, blocked: 0, otherFiltered: 0, wouldScore: 0, sample: [] };
    rows.push(row);
    // The same per-company policy and employer blocklist as processNewJob.
    const companyPolicy = companyFilterPolicy(policy, company.origin);
    const blocked = blockedCompanyReason({ name: company.name, website: company.website ?? company.careersUrl }, blocklist);
    const adapter = getAdapter(company.atsType);
    if (!adapter) {
      row.error = `no adapter for ${company.atsType}`;
      continue;
    }
    try {
      const raw = await adapter.fetchPostings(company, Date.now() + 60_000);
      row.seen = raw.length;
      const drafts = raw.flatMap((posting) => {
        try {
          return [canonicalJobPostingDraftSchema.parse(adapter.normalize(posting, company))];
        } catch {
          return [];
        }
      });
      const fingerprints = drafts.map((draft) => fingerprintDraft(draft));
      const stored = fingerprints.length
        ? new Set(
            (await getDb().select({ fingerprint: jobs.fingerprint }).from(jobs).where(inArray(jobs.fingerprint, fingerprints))).map(
              (r) => r.fingerprint,
            ),
          )
        : new Set<string>();
      drafts.forEach((draft, index) => {
        if (stored.has(fingerprints[index])) return;
        row.new += 1;
        if (titlePrescreen(draft.title, policy, { employmentType: draft.employmentType, descriptionHtml: draft.descriptionHtml })) {
          row.titleRejected += 1;
          return;
        }
        const { verdict } = classifyJobFreshness(
          { postedAt: draft.postedAt ? new Date(draft.postedAt) : null, firstSeenAt: now, postedAtPrecision: draft.postedAtPrecision ?? null },
          now,
          freshnessPolicy,
          { isBaselinePoll: !company.lastSuccessAt },
        );
        if (verdict === "stale") {
          row.stale += 1;
          return;
        }
        if (blocked) {
          row.blocked += 1;
          return;
        }
        const rules = applyRules(draft, companyPolicy);
        const filter = applyFilter(
          {
            title: draft.title,
            employmentType: draft.employmentType,
            locationEligibility: rules.locationEligibility,
            descriptionHtml: draft.descriptionHtml,
            workplaceType: draft.workplaceType,
          },
          companyPolicy,
        );
        if (filter.outcome !== "passed") {
          row.otherFiltered += 1;
          return;
        }
        row.wouldScore += 1;
        if (row.sample.length < 3) row.sample.push(draft.title);
      });
    } catch (error) {
      row.error = error instanceof Error ? error.message.slice(0, 160) : String(error);
    }
  }

  const totals = rows.reduce((sum, row) => sum + row.wouldScore, 0);
  const report = {
    dryRun: true,
    companiesDue: due.length,
    companiesPreviewed: picked.length,
    wouldScore: totals,
    note: "An estimate for these boards: locations are read by the rules alone (a real poll may ask the classifier), and the duplicate and body checks run only in a real poll. Feeds were not fetched.",
    companies: rows,
  };
  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return 0;
  }
  if (picked.length === 0) {
    console.log("No watchlist company is due for a poll (or none is active). Import a watchlist or wait for the tier interval.");
    return 0;
  }
  for (const row of rows) {
    console.log(
      row.error
        ? `${row.company}: ERROR ${row.error}`
        : `${row.company}: ${row.seen} postings, ${row.new} new; ${row.titleRejected} off-target titles, ${row.stale} too old, ${row.blocked ? `${row.blocked} blocked employer, ` : ""}${row.otherFiltered} wrong location/type, ${row.wouldScore} would be scored${row.sample.length ? ` (e.g. ${row.sample.join("; ")})` : ""}`,
    );
  }
  console.log(
    `\nPreviewed ${picked.length} of ${due.length} due companies: an estimated ${totals} posting(s) would reach the scorer (about ${totals} scoring calls).${picked.length < due.length ? " Pass --companies all to preview every due company." : ""}\n${report.note}\nNothing was written.`,
  );
  return 0;
}

async function realRun(args: ReturnType<typeof parseArgs>, json: boolean): Promise<number> {
  const { runPoll } = await import("@/core/pipeline");
  const { buildPollHooks } = await import("@/llm/poll-hooks");
  const noScore = hasFlag(args, "no-score");
  const enrichBudget = newBudget(intOption(args, "max-scores", { min: 0 }) ?? null);
  const classifyBudget = newBudget(intOption(args, "max-classify", { min: 0 }) ?? null);
  let classify;
  let enrich;
  if (!noScore) {
    const hooks = await buildPollHooks();
    classify = budgetedClassify(hooks.classify, classifyBudget);
    enrich = hooks.enrich ? budgetedEnrich(hooks.enrich, enrichBudget) : undefined;
    if (!hooks.enrich) console.warn("Scoring is off: no ready candidate profile in the database (run `npm run config:push`).");
  }
  const started = Date.now();
  const summary = await runPoll({ classify, enrich });
  const wallMs = Date.now() - started;
  if (json) {
    console.log(JSON.stringify({ ...summary, wallMs, budgets: { scores: enrichBudget, classify: classifyBudget } }, null, 2));
  } else {
    console.log(formatPollSummary(summary, { enrich: enrichBudget, classify: classifyBudget }, wallMs));
  }
  return summary.errors.length > 0 && summary.companiesPolled === 0 && summary.feedsPolled === 0 ? 1 : 0;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2), ["dry-run", "no-score", "json"]);
  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL is not set. Run `npm run doctor`.");
    return 1;
  }
  const json = hasFlag(args, "json");
  if (hasFlag(args, "dry-run")) {
    const companies = stringOption(args, "companies") === "all" ? "all" : (intOption(args, "companies", { min: 1 }) ?? 5);
    return dryRun(companies, json);
  }
  return realRun(args, json);
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
