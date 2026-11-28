import { z } from "zod";
import type { ConfigFileKey, ConfigStore, SyncRecord } from "./config-sync";

/**
 * The live `ConfigStore`: reads and writes the settings each configuration
 * file maps to, through the library functions that own them. Imports the
 * database modules lazily so `config:validate` never loads them.
 */

export const CONFIG_SYNC_KEY = "configSync";

const syncRecordSchema = z.object({
  files: z.record(z.string(), z.object({ sha256: z.string(), at: z.string() })),
});

export function liveConfigStore(): ConfigStore {
  return {
    async read(key: ConfigFileKey) {
      const settings = await import("@/core/settings");
      const { SETTING_KEYS, readSetting } = settings;
      switch (key) {
        case "profile":
          return (await settings.getOperatorProfile())?.markdown ?? null;
        case "directives":
          return readSetting(SETTING_KEYS.scoringDirectives, settings.scoringDirectivesSchema);
        case "tracks": {
          const { tracksSchema } = await import("@/core/tracks");
          return readSetting(SETTING_KEYS.tracks, tracksSchema);
        }
        case "gate-policy": {
          const { gatePolicyOverridesSchema } = await import("@/core/scoring-gates");
          return readSetting(SETTING_KEYS.gatePolicy, gatePolicyOverridesSchema);
        }
        case "targeting": {
          const { filterPolicySchema } = await import("@/core/types");
          return readSetting(SETTING_KEYS.filterPolicy, filterPolicySchema);
        }
        case "blocklist": {
          const { companyBlocklistSchema } = await import("@/core/identity");
          return readSetting(SETTING_KEYS.companyBlocklist, companyBlocklistSchema);
        }
      }
    },

    async write(key: ConfigFileKey, value: unknown) {
      const settings = await import("@/core/settings");
      const { clearPayloadDivergence } = await import("@/core/config-upgrades");
      switch (key) {
        case "profile":
          await settings.setOperatorProfile(value as string);
          await clearPayloadDivergence("operatorProfile");
          return [];
        case "directives":
          await settings.setScoringDirectives(value as string);
          await clearPayloadDivergence("scoringDirectives");
          return [];
        case "tracks":
          await settings.applyTracks(value as Parameters<typeof settings.applyTracks>[0]);
          return [];
        case "gate-policy":
          await settings.applyGatePolicyOverrides(value as Parameters<typeof settings.applyGatePolicyOverrides>[0]);
          return [];
        case "targeting": {
          const { applyTargeting } = await import("@/core/targeting-file");
          const result = await applyTargeting(value as Parameters<typeof applyTargeting>[0]);
          const notes: string[] = [];
          if (result.feedsUpdated.length) notes.push(`feed queries regenerated: ${result.feedsUpdated.join(", ")}`);
          if (result.trialReportStarted) notes.push("trial-term report restarted (title.wideNetTerms changed)");
          return notes;
        }
        case "blocklist": {
          const { applyBlocklist } = await import("@/core/targeting-file");
          await applyBlocklist(value as Parameters<typeof applyBlocklist>[0]);
          return [];
        }
      }
    },

    async readSyncRecord(): Promise<SyncRecord> {
      const { readSetting } = await import("@/core/settings");
      return ((await readSetting(CONFIG_SYNC_KEY, syncRecordSchema)) ?? { files: {} }) as SyncRecord;
    },

    async writeSyncRecord(record: SyncRecord) {
      const { writeSetting } = await import("@/core/settings");
      await writeSetting(CONFIG_SYNC_KEY, syncRecordSchema, record);
    },
  };
}
