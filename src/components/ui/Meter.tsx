import { cx } from "./cx";

/**
 * Meter (DESIGN-V3 §4) — a 2px rounded track with a fill in the item's tier
 * color. No labels inside; the figure lives above it. `pct` is 0–100; `fill`
 * is a CSS color string (default body). Presentational.
 */
export function Meter({
  pct,
  fill = "var(--color-body)",
  className,
}: {
  pct: number;
  fill?: string;
  className?: string;
}) {
  return (
    <div
      className={cx("h-0.5 overflow-hidden rounded-full", className)}
      style={{ background: "rgba(231,226,216,0.08)" }}
    >
      <div
        className="h-full"
        style={{ width: `${Math.max(0, Math.min(100, pct))}%`, background: fill }}
      />
    </div>
  );
}
