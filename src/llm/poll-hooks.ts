import type { EnrichmentHook } from "@/core/pipeline";
import type { ClassifyFn } from "@/core/normalize";
import { createClassifier } from "@/llm/classifier";
import { createEnrichmentHook, ProfileNotReadyError } from "@/llm/enrichment-hook";

/**
 * Build the classifier + enrichment hooks for a poll run. Shared by the cron
 * route (/api/poll) and the dashboard's manual "Poll now" action so both
 * exercise the identical pipeline. A missing/stubbed operator profile degrades
 * to no-enrichment (jobs keep their filterOutcome, route stays null) rather
 * than failing the poll.
 */
export interface PollHooks {
  classify: ClassifyFn;
  enrich: EnrichmentHook | undefined;
}

export async function buildPollHooks(): Promise<PollHooks> {
  const { classify } = createClassifier();

  let enrich: EnrichmentHook | undefined;
  try {
    enrich = await createEnrichmentHook();
  } catch (error) {
    if (error instanceof ProfileNotReadyError) {
      console.warn(`enrichment disabled: ${error.message}`);
    } else {
      throw error;
    }
  }

  return { classify, enrich };
}
