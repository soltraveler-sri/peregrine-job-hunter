import type { ClassifyFn } from "@/core/normalize";
import type { EnrichmentHook, PollRunSummary } from "@/core/pipeline";

/**
 * Helpers for `npm run poll:once`: a bound on the model calls one run may
 * make, and the summary printed afterwards.
 */

export interface CallBudget {
  /** Calls allowed; null = no bound beyond the weekly caps. */
  limit: number | null;
  used: number;
  /** Calls refused because the bound was reached. */
  refused: number;
}

export function newBudget(limit: number | null): CallBudget {
  return { limit, used: 0, refused: 0 };
}

/**
 * Wrap the enrichment hook so at most `budget.limit` jobs are scored. A job
 * past the bound is reported `deferred`, which leaves it unscored for a later
 * poll's backfill, exactly as when the model provider is unavailable.
 */
export function budgetedEnrich(enrich: EnrichmentHook, budget: CallBudget): EnrichmentHook {
  return async (ctx) => {
    if (budget.limit !== null && budget.used >= budget.limit) {
      budget.refused += 1;
      return { llmCalled: false, deferred: true };
    }
    const result = await enrich(ctx);
    if (result.llmCalled) budget.used += 1;
    return result;
  };
}

/**
 * Wrap the location classifier the same way. Past the bound it answers null
 * ("unavailable"), and the deterministic rules' reading is kept.
 */
export function budgetedClassify(classify: ClassifyFn, budget: CallBudget): ClassifyFn {
  return async (input) => {
    if (budget.limit !== null && budget.used >= budget.limit) {
      budget.refused += 1;
      return null;
    }
    budget.used += 1;
    return classify(input);
  };
}

export function formatPollSummary(
  summary: PollRunSummary,
  budgets: { enrich: CallBudget; classify: CallBudget },
  wallMs: number,
): string {
  if (summary.skipped === "in_progress") return "Another poll is already running; nothing was done.";
  const lines = [
    `Poll finished in ${Math.round(wallMs / 1000)} s.`,
    `  boards: ${summary.companiesPolled} of ${summary.companiesDue} due companies polled, ${summary.jobsSeen} postings seen, ${summary.jobsNew} new, ${summary.jobsClosed} closed`,
    `  feeds:  ${summary.feedsPolled} of ${summary.feedsDue} due feeds polled, ${summary.jobsSeenFeed} postings seen, ${summary.jobsNewFeed} new`,
    `  model calls: ${summary.llmCallsEnrichment} scoring, ${summary.llmCallsClassifier} location classifier` +
      (summary.backfilledEnrichments ? ` (backfill scored ${summary.backfilledEnrichments})` : ""),
  ];
  if (budgets.enrich.refused) {
    lines.push(`  ${budgets.enrich.refused} job(s) left unscored by --max-scores; a later poll scores them`);
  }
  if (budgets.classify.refused) {
    lines.push(`  ${budgets.classify.refused} location reading(s) kept to the rules by --max-classify`);
  }
  if (summary.outOfBudget) lines.push("  the time budget ran out; the remaining companies wait for the next poll");
  if (summary.errors.length) {
    lines.push(`  ${summary.errors.length} error(s):`);
    for (const error of summary.errors.slice(0, 10)) lines.push(`    ${error.message.slice(0, 160)}`);
  }
  lines.push("", "See what was found: npm run jobs -- list --since 1h --all");
  return lines.join("\n");
}
