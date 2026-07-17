export interface PollResult { skipped?: string | null; companiesPolled?: number; jobsNew?: number; outOfBudget?: boolean; error?: string }

/** Real, quota-spending manual poll entry point shared by the form action and steering executor. */
export async function triggerPollMutation(): Promise<PollResult> {
  const { runPoll } = await import("@/core/pipeline");
  const { buildPollHooks } = await import("@/llm/poll-hooks");
  const { classify, enrich } = await buildPollHooks();
  return runPoll({ classify, enrich, timeBudgetMs: 45_000 }).catch((error: unknown) => ({ error: error instanceof Error ? error.message.slice(0, 200) : "poll failed" }));
}
