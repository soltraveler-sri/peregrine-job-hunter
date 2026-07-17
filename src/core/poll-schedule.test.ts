import { describe, expect, it } from "vitest";
import {
  countOpenSlots,
  DEFAULT_POLL_SCHEDULE,
  minutesSinceWindowOpened,
  pollWindowState,
} from "./poll-schedule";

// DEFAULT_POLL_SCHEDULE: 09:00–21:00 America/New_York, weekdays only.
// 2026-06-10 is a Wednesday (EDT, UTC-4): 13:00 UTC = 09:00 ET, 01:00 UTC(next) = 21:00 ET.
const s = DEFAULT_POLL_SCHEDULE;

describe("pollWindowState (business-hours + weekend, DST-aware)", () => {
  it("open during the weekday window (9am–9pm ET)", () => {
    expect(pollWindowState(s, new Date("2026-06-10T13:00:00Z")).open).toBe(true); // 09:00 ET
    expect(pollWindowState(s, new Date("2026-06-10T20:00:00Z")).open).toBe(true); // 16:00 ET
    expect(pollWindowState(s, new Date("2026-06-11T00:50:00Z")).open).toBe(true); // 20:50 ET (Wed)
  });

  it("closed off-hours on a weekday", () => {
    const early = pollWindowState(s, new Date("2026-06-10T12:00:00Z")); // 08:00 ET
    expect(early.open).toBe(false);
    expect(early.reason).toBe("off_hours");
    const late = pollWindowState(s, new Date("2026-06-11T01:30:00Z")); // 21:30 ET
    expect(late.open).toBe(false);
    expect(late.reason).toBe("off_hours");
  });

  it("closed all day on weekends (default), with reason 'weekend'", () => {
    // 2026-06-13 is a Saturday; noon ET = 16:00 UTC, inside business hours but a weekend.
    const sat = pollWindowState(s, new Date("2026-06-13T16:00:00Z"));
    expect(sat.open).toBe(false);
    expect(sat.reason).toBe("weekend");
  });

  it("weekends:true opens the weekend within business hours", () => {
    const open = pollWindowState({ ...s, weekends: true }, new Date("2026-06-13T16:00:00Z"));
    expect(open.open).toBe(true);
  });

  it("businessHoursOnly:false stays open around the clock on weekdays", () => {
    const at3am = pollWindowState({ ...s, businessHoursOnly: false }, new Date("2026-06-10T07:00:00Z")); // 03:00 ET Wed
    expect(at3am.open).toBe(true);
  });
});

describe("minutesSinceWindowOpened", () => {
  it("null when closed", () => {
    expect(minutesSinceWindowOpened(s, new Date("2026-06-10T12:00:00Z"))).toBeNull(); // 08:00 ET
  });
  it("minutes since 9am ET when open", () => {
    expect(minutesSinceWindowOpened(s, new Date("2026-06-10T13:05:00Z"))).toBe(5); // 09:05 ET
    expect(minutesSinceWindowOpened(s, new Date("2026-06-10T15:30:00Z"))).toBe(2 * 60 + 30); // 11:30 ET
  });
  it("large (always settled) in 24h mode", () => {
    expect(minutesSinceWindowOpened({ ...s, businessHoursOnly: false }, new Date("2026-06-10T07:00:00Z"))).toBe(1440);
  });
});

describe("countOpenSlots (expected poll slots for the heartbeat)", () => {
  it("~72 ten-minute slots across one weekday window", () => {
    // a 24h span that contains exactly one full weekday window (Wed)
    const start = new Date("2026-06-10T01:00:00Z"); // Mon-ish off-hours
    const end = new Date("2026-06-11T01:00:00Z"); // Wed 21:00 ET — end of window
    const n = countOpenSlots(s, start, end);
    expect(n).toBeGreaterThanOrEqual(70);
    expect(n).toBeLessThanOrEqual(73);
  });

  it("zero across a fully-closed weekend span", () => {
    // Sat 02:00 UTC → Sun 02:00 UTC, weekends off → no open slots
    const n = countOpenSlots(s, new Date("2026-06-13T02:00:00Z"), new Date("2026-06-14T02:00:00Z"));
    expect(n).toBe(0);
  });
});
