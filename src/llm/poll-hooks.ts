import type { EnrichmentHook } from "@/core/pipeline";
import type { ClassifyFn } from "@/core/normalize";
import { createClassifier } from "@/llm/classifier";
import { createEnrichmentHook, ProfileNotReadyError } from "@/llm/enrichment-hook";

/**
 * Build the classifier + enrichment hooks for a poll run. Shared by the cron
 * route (/api/poll) and the dashboard's manual "Poll now" action so both
 * exercise the identical pipeline. A missing or stubbed candidate profile
 * degrades to no enrichment (jobs keep their filterOutcome, route stays null)
 * rather than failing the poll.
 */
export interface PollHooks {
  classify: ClassifyFn;
  enrich: EnrichmentHook | undefined;
}

export async function buildPollHooks(): Promise<PollHooks> {
  // Pending config upgrades run BEFORE the hook reads the profile, gate policy
  // and tracks. Otherwise the first poll after an upgrade scores on the old
  // settings. runPoll's own call is then a no-op. A failure here never blocks
  // the poll; runPoll retries it.
  try {
    const { applyPendingConfigUpgrades } = await import("@/core/config-upgrades");
    const upgrade = await applyPendingConfigUpgrades();
    if (upgrade.applied) {
      console.log(JSON.stringify({ at: "configUpgrade", id: upgrade.upgradeId, steps: upgrade.steps }));
    }
  } catch (error) {
    console.error(
      `config upgrade before hooks failed (non-fatal, runPoll retries): ${error instanceof Error ? error.message : error}`,
    );
  }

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
