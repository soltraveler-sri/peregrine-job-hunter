import { cx } from "./cx";

/**
 * Panel — a blended surface (DESIGN-V3). A soft folded panel with a raking-light
 * sheen and an optional section-style header (wide-tracked mono label left,
 * `aside` slot right, parted from the body by a fading hairline rule). `hud`
 * adds faint bone corner ticks for a locked/failing panel; `flush` removes body
 * padding for tables and registers. Presentational; API preserved from v1.
 */
export function Panel({
  label,
  aside,
  hud = false,
  flush = false,
  className,
  children,
}: {
  label?: string;
  aside?: React.ReactNode;
  hud?: boolean;
  flush?: boolean;
  className?: string;
  children?: React.ReactNode;
}) {
  const hasHeader = Boolean(label || aside);
  return (
    <section className={cx("facet overflow-hidden", hud && "hud", className)}>
      <div className="sheen" />
      {hasHeader && (
        <header className="relative flex items-center justify-between gap-3 px-5 py-3">
          {label ? <span className="tlm">{label}</span> : <span />}
          {aside}
          <span
            className="pointer-events-none absolute inset-x-5 bottom-0 h-px"
            style={{ background: "var(--pg-rule-h-left)" }}
          />
        </header>
      )}
      <div className={cx("relative", !flush && "px-5 py-4")}>{children}</div>
    </section>
  );
}
