import { z } from "zod";

/**
 * Polling schedule: the cron only does real work during
 * the US business day and skips weekends by default. Boards are inventory —
 * a job posted overnight is usually still there when polling resumes — so this
 * cuts redundant board fetches. A posting is picked up when the window reopens
 * only while it is younger than the freshness ceiling (default 72 hours, which
 * covers a weekend); the freshness gate still instant-alerts anything seen
 * within 24h.
 *
 * Default window: 09:00–21:00 America/New_York = the start of the East-Coast
 * workday through 18:00 Pacific (close of the West-Coast workday). The window
 * is evaluated in an IANA timezone, so it tracks DST automatically.
 */

export const pollScheduleSchema = z.object({
  /** When false, poll around the clock (only the weekend rule still applies). */
  businessHoursOnly: z.boolean(),
  /** Inclusive start hour [0,23] in `timezone`. */
  startHour: z.number().int().min(0).max(23),
  /** Exclusive end hour [1,24] in `timezone`. */
  endHour: z.number().int().min(1).max(24),
  timezone: z.string().min(1),
  /** Poll on Saturday/Sunday? Off by default. */
  weekends: z.boolean(),
});

export type PollSchedule = z.infer<typeof pollScheduleSchema>;

export const DEFAULT_POLL_SCHEDULE: PollSchedule = {
  businessHoursOnly: true,
  startHour: 9,
  endHour: 21, // 9 PM ET = 6 PM PT
  timezone: "America/New_York",
  weekends: false,
};

interface CivilTime {
  weekday: string; // "Mon".."Sun"
  hour: number; // 0..23 in the schedule timezone
  minute: number;
}

function civilTime(tz: string, now: Date): CivilTime {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  let hour = parseInt(get("hour"), 10);
  if (hour === 24) hour = 0; // some runtimes render midnight as "24"
  return { weekday: get("weekday"), hour, minute: parseInt(get("minute"), 10) || 0 };
}

export type PollClosedReason = "off_hours" | "weekend";

export interface PollWindowState {
  open: boolean;
  reason?: PollClosedReason;
}

/** Is polling expected right now under this schedule? */
export function pollWindowState(schedule: PollSchedule, now: Date): PollWindowState {
  const { weekday, hour } = civilTime(schedule.timezone, now);
  const isWeekend = weekday === "Sat" || weekday === "Sun";
  if (isWeekend && !schedule.weekends) return { open: false, reason: "weekend" };
  if (schedule.businessHoursOnly && (hour < schedule.startHour || hour >= schedule.endHour)) {
    return { open: false, reason: "off_hours" };
  }
  return { open: true };
}

/**
 * Minutes the window has been open at `now` (null when closed). Used by the
 * heartbeat to avoid alarming the moment a window reopens (e.g. Monday 9am,
 * before the first poll of the day has run). 24h mode reports a large value
 * (always "settled").
 */
export function minutesSinceWindowOpened(schedule: PollSchedule, now: Date): number | null {
  if (!pollWindowState(schedule, now).open) return null;
  if (!schedule.businessHoursOnly) return 24 * 60; // open all day → always settled
  const { hour, minute } = civilTime(schedule.timezone, now);
  return (hour - schedule.startHour) * 60 + minute;
}

/**
 * Count the 10-minute poll slots that fall inside open windows over
 * [start, end]. The heartbeat judges run-count against this (not a flat
 * 144/day) so a windowed/weekday schedule isn't flagged as a dead cron.
 */
export function countOpenSlots(
  schedule: PollSchedule,
  start: Date,
  end: Date,
  stepMinutes = 10,
): number {
  let count = 0;
  const stepMs = stepMinutes * 60_000;
  for (let t = start.getTime(); t <= end.getTime(); t += stepMs) {
    if (pollWindowState(schedule, new Date(t)).open) count += 1;
  }
  return count;
}
