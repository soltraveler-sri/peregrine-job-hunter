import {
  getFilterPolicy,
  getFreshnessPolicy,
  getLlmCaps,
  getPollSchedule,
  getSeniorityPolicy,
  getTimezone,
} from "@/core/settings";

export async function getSettings() {
  const [filterPolicy, caps, freshness, seniorityPolicy, schedule, timezone] =
    await Promise.all([
      getFilterPolicy(),
      getLlmCaps(),
      getFreshnessPolicy(),
      getSeniorityPolicy(),
      getPollSchedule(),
      getTimezone(),
    ]);
  return { filterPolicy, caps, freshness, seniorityPolicy, schedule, timezone };
}
