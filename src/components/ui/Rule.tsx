import { cx } from "./cx";

/**
 * Rule — a hairline light-rule that replaces a border (DESIGN-V3 §2). Horizontal
 * by default (a line of light fading to nothing at both ends, inset from the
 * panel edges); `vertical` for a column divider. Presentational.
 */
export function Rule({
  vertical = false,
  className,
  inset = true,
}: {
  vertical?: boolean;
  /** Inset a horizontal rule from the panel edges (the handoff's `margin:0 26px`). */
  inset?: boolean;
  className?: string;
}) {
  if (vertical) {
    return (
      <div
        className={cx("w-px flex-none self-stretch", className)}
        style={{ background: "var(--pg-rule-v)" }}
      />
    );
  }
  return (
    <div
      className={cx("h-px", inset ? "mx-[26px]" : "", className)}
      style={{ background: "var(--pg-rule-h)" }}
    />
  );
}
