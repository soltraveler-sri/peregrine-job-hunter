import { cx } from "./cx";

/**
 * SectionHeader — the universal pattern that opens every zone inside a Console
 * (DESIGN-V3 §4): a wide-tracked mono label, an optional mono sub, a fading
 * hairline rule that fills the remaining width, and an optional right slot
 * (meta readout or chip). Presentational.
 */
export function SectionHeader({
  label,
  sub,
  right,
  className,
}: {
  label: string;
  sub?: React.ReactNode;
  right?: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cx("flex items-center gap-3", className)}>
      <span className="whitespace-nowrap font-mono text-[9.5px] uppercase tracking-[0.25em] text-mid">
        {label}
      </span>
      {sub && (
        <span className="whitespace-nowrap font-mono text-[8px] uppercase tracking-[0.15em] text-faint">
          {sub}
        </span>
      )}
      <span
        className="h-px flex-1"
        style={{ background: "var(--pg-rule-h-left)" }}
      />
      {right}
    </div>
  );
}
