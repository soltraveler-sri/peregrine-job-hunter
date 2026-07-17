import { cx } from "./cx";

/**
 * Chip (DESIGN-V3 §4) — a mono micro-label on a faint bone wash: cover-letter
 * angles, alert-card sections/projects, template tags. `bordered` adds the
 * hairline outline used for "selected/angle" chips. Presentational.
 */
export function Chip({
  bordered = false,
  className,
  children,
}: {
  bordered?: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <span
      className={cx(
        "inline-flex items-center whitespace-nowrap rounded-[3px] px-2.5 py-1.5 font-mono text-[10px] tracking-[0.05em] text-text-2",
        className,
      )}
      style={{
        background: "rgba(231,226,216,0.05)",
        border: bordered ? "1px solid rgba(231,226,216,0.16)" : undefined,
      }}
    >
      {children}
    </span>
  );
}
