import { cx } from "./cx";

/**
 * Button (DESIGN-V3 §4). `primary` is the rare bone-gradient "signal"
 * affordance — at most one per view — dark text on a bone gradient with a soft
 * glow. `ghost` is transparent with a hairline border that lifts one luminance
 * step on hover. Renders an <a> when `href` is set, else a <button>. The visual
 * recipes live as `.pg-btn-*` classes in globals.css. Presentational.
 */
type Variant = "primary" | "ghost";

export function Button({
  variant = "ghost",
  href,
  type = "button",
  disabled,
  onClick,
  target,
  rel,
  title,
  className,
  children,
}: {
  variant?: Variant;
  href?: string;
  type?: "button" | "submit";
  disabled?: boolean;
  onClick?: React.MouseEventHandler;
  target?: string;
  rel?: string;
  title?: string;
  className?: string;
  children: React.ReactNode;
}) {
  const cls = cx(
    "pg-btn",
    variant === "primary" ? "pg-btn-primary" : "pg-btn-ghost",
    className,
  );
  if (href) {
    return (
      <a href={href} className={cls} target={target} rel={rel} title={title} onClick={onClick}>
        {children}
      </a>
    );
  }
  return (
    <button
      type={type}
      className={cls}
      disabled={disabled}
      onClick={onClick}
      title={title}
    >
      {children}
    </button>
  );
}
