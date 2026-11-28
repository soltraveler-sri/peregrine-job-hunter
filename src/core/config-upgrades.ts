import { z } from "zod";
import { readSetting, writeSetting } from "./settings";

/**
 * One-shot, idempotent runtime config upgrades.
 *
 * The pipeline's live configuration (candidate profile, scoring directives,
 * tracks, filter policy, gate policy, blocklist, feed sources) is DB-backed.
 * Most changes to it go through the push scripts (`npm run config:push`) or
 * the dashboard. This module exists for the rarer change that must land WITH
 * a code release and take effect on the next poll without a manual script
 * run: for example, a new policy field whose shipped default an existing
 * instance should adopt.
 *
 * Each upgrade is registered under a stable id in `CONFIG_UPGRADES`, recorded
 * in the settings table once every step has succeeded, and must be
 * individually idempotent, so a partial failure simply retries on the next
 * poll. The registry is empty in a fresh release: an instance's own
 * configuration belongs to its operator, and an upgrade must never overwrite
 * a value the operator edited (see `payload-guard.ts` for the hash-guarded
 * pattern to follow when replacing a document).
 */

export const APPLIED_CONFIG_UPGRADES_KEY = "appliedConfigUpgrades";

export interface ConfigUpgrade {
  /** Stable, never reused, e.g. "2027-01-15-new-gate-default". */
  id: string;
  /** Run every step; return a short label per step that did something. */
  apply: () => Promise<string[]>;
}

/** Registered upgrades, oldest first. */
export const CONFIG_UPGRADES: readonly ConfigUpgrade[] = [];

export const CONFIG_UPGRADE_IDS: readonly string[] = CONFIG_UPGRADES.map((upgrade) => upgrade.id);

export interface ConfigUpgradeSummary {
  upgradeId: string;
  applied: boolean;
  steps: string[];
}

/**
 * Apply every registered upgrade not yet recorded. The id is recorded only
 * after all of its steps succeed, so a thrown step retries on the next poll
 * without re-doing completed work.
 */
export async function applyPendingConfigUpgrades(
  upgrades: readonly ConfigUpgrade[] = CONFIG_UPGRADES,
): Promise<ConfigUpgradeSummary> {
  if (upgrades.length === 0) return { upgradeId: "", applied: false, steps: [] };
  const recorded = (await readSetting(APPLIED_CONFIG_UPGRADES_KEY, z.array(z.string()))) ?? [];
  const ran: { id: string; steps: string[] }[] = [];
  for (const upgrade of upgrades) {
    if (recorded.includes(upgrade.id)) continue;
    const steps = await upgrade.apply();
    recorded.push(upgrade.id);
    await writeSetting(APPLIED_CONFIG_UPGRADES_KEY, z.array(z.string()), recorded);
    ran.push({ id: upgrade.id, steps });
  }
  return {
    upgradeId: ran.map((upgrade) => upgrade.id).join("+"),
    applied: ran.length > 0,
    steps: ran.flatMap((upgrade) => upgrade.steps.map((step) => `${upgrade.id}:${step}`)),
  };
}

/**
 * A payload an upgrade or push found edited in the dashboard and kept. The
 * dashboard's settings page shows it; a successful `--force` push of that
 * payload clears it.
 */
export const PAYLOAD_DIVERGENCE_KEY = "payloadDivergence";
export const payloadDivergenceSchema = z.partialRecord(
  z.enum(["operatorProfile", "scoringDirectives"]),
  z.object({ detectedAt: z.string(), upgradeId: z.string(), repoMarker: z.string() }),
);
export type PayloadDivergence = z.infer<typeof payloadDivergenceSchema>;

export async function getPayloadDivergence(): Promise<PayloadDivergence> {
  return (await readSetting(PAYLOAD_DIVERGENCE_KEY, payloadDivergenceSchema)) ?? {};
}

export async function clearPayloadDivergence(key: "operatorProfile" | "scoringDirectives"): Promise<void> {
  const current = await getPayloadDivergence();
  if (!(key in current)) return;
  const next = { ...current };
  delete next[key];
  await writeSetting(PAYLOAD_DIVERGENCE_KEY, payloadDivergenceSchema, next);
}
