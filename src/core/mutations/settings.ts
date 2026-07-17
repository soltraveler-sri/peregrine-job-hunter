import { z } from "zod";
import {
  filterPolicySchema,
  freshnessPolicySchema,
  llmCapsSchema,
  operatorProfileSchema,
  seniorityPolicySchema,
  type FilterPolicy,
  type FreshnessPolicy,
  type LlmCaps,
  type OperatorProfile,
  type SeniorityPolicy,
} from "@/core/types";
import { pollScheduleSchema, type PollSchedule } from "@/core/poll-schedule";
import {
  readSetting,
  SETTING_KEYS,
  writeSetting,
  deleteSetting,
} from "@/core/settings";

export const timezoneSchema = z
  .string()
  .min(1)
  .refine((timezone) => {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: timezone });
      return true;
    } catch {
      return false;
    }
  }, "timezone must be a valid IANA timezone");
export const profileMarkdownSchema = z.string();

interface SettingMutationResult<T> {
  value: T;
  prior: T | null;
}

async function replaceSetting<T>(
  key: string,
  schema: z.ZodType<T>,
  value: T,
): Promise<SettingMutationResult<T>> {
  const prior = await readSetting(key, schema);
  await writeSetting(key, schema, value);
  return { value, prior };
}

export async function restoreSetting<T>(
  key: string,
  schema: z.ZodType<T>,
  prior: T | null,
): Promise<void> {
  if (prior === null) await deleteSetting(key);
  else await writeSetting(key, schema, prior);
}

export const setFilterPolicyMutation = (value: FilterPolicy) =>
  replaceSetting(SETTING_KEYS.filterPolicy, filterPolicySchema, value);
export const setCapsMutation = (value: LlmCaps) =>
  replaceSetting(SETTING_KEYS.llmCaps, llmCapsSchema, value);
export const setFreshnessMutation = (value: FreshnessPolicy) =>
  replaceSetting(SETTING_KEYS.freshnessPolicy, freshnessPolicySchema, value);
export const setSeniorityPolicyMutation = (value: SeniorityPolicy) =>
  replaceSetting(SETTING_KEYS.seniorityPolicy, seniorityPolicySchema, value);
export const setPollScheduleMutation = (value: PollSchedule) =>
  replaceSetting(SETTING_KEYS.pollSchedule, pollScheduleSchema, value);
export const setTimezoneMutation = (timezone: string) =>
  replaceSetting(SETTING_KEYS.timezone, timezoneSchema, timezone);

export async function updateProfileMutation(
  markdown: string,
): Promise<SettingMutationResult<OperatorProfile>> {
  const value: OperatorProfile = operatorProfileSchema.parse({
    markdown,
    updatedAt: new Date().toISOString(),
  });
  return replaceSetting(SETTING_KEYS.operatorProfile, operatorProfileSchema, value);
}
