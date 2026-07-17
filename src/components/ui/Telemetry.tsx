import { cx } from "./cx";

/**
 * Telemetry — a labelled readout: a wide-tracked mono caps label over a tabular
 * mono value. The atomic unit of the instrument panel. `accent` lights the value
 * bone (a live/acquired metric). Presentational; API preserved from v1.
 */
export function Telemetry({
  label,
  value,
  accent = false,
  className,
}: {
  label: string;
  value: React.ReactNode;
  accent?: boolean;
  className?: string;
}) {
  return (
    <div className={cx("flex flex-col gap-2", className)}>
      <span className="tlm">{label}</span>
      <span
        className={cx(
          "font-mono text-sm tabular-nums",
          accent ? "text-bone" : "text-body",
        )}
      >
        {value}
      </span>
    </div>
  );
}
