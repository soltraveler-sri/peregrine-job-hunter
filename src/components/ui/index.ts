/**
 * Peregrine UI kit — presentational primitives for the dashboard surfaces.
 * Pure view components: props in, markup out. No data, API, or DB access.
 * Safe to import from any server or client component. See DESIGN-V3.md §4.
 */
export { cx } from "./cx";
export { Console } from "./Console";
export { Panel } from "./Panel";
export { SectionHeader } from "./SectionHeader";
export { Rule } from "./Rule";
export { SignalDot } from "./SignalDot";
export { ScoreBadge } from "./ScoreBadge";
export { ScoreNumeral, Verdict } from "./ScoreNumeral";
export { Pill, TierPill } from "./Pill";
export { Chip } from "./Chip";
export { Button } from "./Button";
export { Meter } from "./Meter";
export { Telemetry } from "./Telemetry";
export { AutoGrowTextarea } from "./AutoGrowTextarea";
export {
  tempMeta,
  scoreColor,
  scoreGlow,
  verdict,
  verdictColor,
  TEMP_RANK,
  type Temp,
  type TempMeta,
} from "./temp";
