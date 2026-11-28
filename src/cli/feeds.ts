/**
 * Worst-case monthly credit spend of a paid feed (TheirStack bills one credit
 * per posting returned), from its per-cycle budget, its interval and the poll
 * schedule. A worst case: a cycle that finds fewer new postings spends less.
 */

export interface ScheduleShape {
  businessHoursOnly: boolean;
  startHour: number;
  endHour: number;
  weekends: boolean;
}

/** Poll days in a 30-day month: about 22 weekdays, or 30 with weekends. */
export function pollDaysPerMonth(schedule: Pick<ScheduleShape, "weekends">): number {
  return schedule.weekends ? 30 : 22;
}

export function cyclesPerDay(intervalMinutes: number, schedule: ScheduleShape): number {
  const windowMinutes = schedule.businessHoursOnly ? Math.max(0, schedule.endHour - schedule.startHour) * 60 : 24 * 60;
  return Math.ceil(windowMinutes / Math.max(1, intervalMinutes));
}

export function monthlyCreditCeiling(input: { creditBudget: number; intervalMinutes: number; schedule: ScheduleShape }): number {
  return input.creditBudget * cyclesPerDay(input.intervalMinutes, input.schedule) * pollDaysPerMonth(input.schedule);
}
