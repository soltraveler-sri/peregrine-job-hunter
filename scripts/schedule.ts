import { config } from "dotenv";
config({ path: [".env.local", ".env"], quiet: true });

/**
 * Show or set when Peregrine polls, and the timezone used for display and the
 * digest. The same settings are editable in the dashboard (Settings); this
 * lets a coding agent set them during setup without a browser.
 *
 *   npm run schedule                          # show
 *   npm run schedule -- --json                # show, machine-readable
 *   npm run schedule -- set --timezone America/Los_Angeles
 *        [--start 8] [--end 20] [--weekends on|off] [--business-hours on|off]
 *
 * Hours are in the given timezone: --start is inclusive (0-23), --end exclusive
 * (1-24). With --business-hours off, polling runs around the clock (the weekend
 * rule still applies). Setting --timezone sets both the poll-window timezone and
 * the display timezone.
 */

import { hasFlag, parseArgs, stringOption } from "@/cli/args";

function validTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function onOff(value: string | undefined, flag: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (value === "on" || value === "true") return true;
  if (value === "off" || value === "false") return false;
  throw new Error(`${flag} must be on or off`);
}

function hour(value: string | undefined, flag: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${flag} must be a whole hour from ${min} to ${max}`);
  return n;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2), ["json"]);
  const [command] = args.positionals;
  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL is not set. Run `npm run doctor`.");
    return 1;
  }
  const { getPollSchedule, setPollSchedule, getTimezone, writeSetting, SETTING_KEYS } = await import("@/core/settings");
  const { pollScheduleSchema } = await import("@/core/poll-schedule");
  const { z } = await import("zod");

  if (command === "set") {
    const current = await getPollSchedule();
    const timezone = stringOption(args, "timezone");
    if (timezone !== undefined && !validTimezone(timezone)) {
      throw new Error(`unknown timezone "${timezone}" (use an IANA name such as America/Chicago)`);
    }
    const next = pollScheduleSchema.parse({
      ...current,
      ...(timezone !== undefined ? { timezone } : {}),
      ...(hour(stringOption(args, "start"), "--start", 0, 23) !== undefined ? { startHour: Number(stringOption(args, "start")) } : {}),
      ...(hour(stringOption(args, "end"), "--end", 1, 24) !== undefined ? { endHour: Number(stringOption(args, "end")) } : {}),
      ...(onOff(stringOption(args, "weekends"), "--weekends") !== undefined ? { weekends: onOff(stringOption(args, "weekends"), "--weekends") } : {}),
      ...(onOff(stringOption(args, "business-hours"), "--business-hours") !== undefined
        ? { businessHoursOnly: onOff(stringOption(args, "business-hours"), "--business-hours") }
        : {}),
    });
    if (next.businessHoursOnly && next.endHour <= next.startHour) {
      throw new Error("--end must be later than --start");
    }
    await setPollSchedule(next);
    if (timezone !== undefined) await writeSetting(SETTING_KEYS.timezone, z.string().min(1), timezone);
  } else if (command !== undefined) {
    console.error("usage: npm run schedule [-- --json] | npm run schedule -- set --timezone <tz> [--start H] [--end H] [--weekends on|off] [--business-hours on|off]");
    return 2;
  }

  const schedule = await getPollSchedule();
  const displayTimezone = await getTimezone();
  if (hasFlag(args, "json")) {
    console.log(JSON.stringify({ schedule, displayTimezone }, null, 2));
  } else {
    const window = schedule.businessHoursOnly
      ? `${schedule.startHour}:00-${schedule.endHour}:00 ${schedule.timezone}`
      : `around the clock (${schedule.timezone})`;
    console.log(`Polling: ${window}, ${schedule.weekends ? "weekends included" : "weekdays only"}. Display timezone: ${displayTimezone}.`);
  }
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
