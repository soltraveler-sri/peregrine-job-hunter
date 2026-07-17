import { cx } from "./cx";

type Tone = "live" | "ok" | "warn" | "fail" | "idle";

/**
 * SignalDot — a single status indicator (DESIGN-V3). `live` is a filled body dot
 * that breathes (the sensor is on); `fail` reaches bone with a glow (it demands
 * attention); `warn`/`ok` recede through greys; `idle` is hollow (a 1px ring —
 * paused/disabled). Optional trailing mono label. Presentational; API preserved.
 */
const TONE: Record<Tone, string> = {
  live: "bg-body pulse signal-glow",
  ok: "bg-mid",
  warn: "bg-text-2",
  fail: "bg-bone",
  idle: "border border-dim bg-transparent",
};

export function SignalDot({
  tone = "idle",
  label,
  className,
}: {
  tone?: Tone;
  label?: string;
  className?: string;
}) {
  return (
    <span className={cx("inline-flex items-center gap-2", className)}>
      <span
        className={cx("size-1.5 shrink-0 rounded-full", TONE[tone])}
        style={tone === "fail" ? { boxShadow: "var(--pg-dot-glow-fail)" } : undefined}
      />
      {label && <span className="tlm">{label}</span>}
    </span>
  );
}
