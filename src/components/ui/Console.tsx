import { cx } from "./cx";

/**
 * Console — the one blended structural container per surface (DESIGN-V3 §3-4).
 * A soft folded panel with a raking-light sheen; sections live OPEN inside it,
 * parted by SectionHeaders and Rules — never nested boxes. Presentational.
 */
export function Console({
  className,
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <section className={cx("facet overflow-hidden", className)}>
      <div className="sheen" />
      {children}
    </section>
  );
}
