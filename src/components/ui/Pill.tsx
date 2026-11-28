import { cx } from "./cx";

type Tone = "signal" | "ok" | "warn" | "fail" | "neutral";

/**
 * Tones map onto luminance, not color (DESIGN-V3 Law 3). `signal`/`fail` reach
 * for bone (they demand attention); `warn` brightens; `ok`/`neutral` recede.
 */
const TONE: Record<Tone, string> = {
  signal: "text-bone [background:rgba(231,226,216,0.08)]",
  fail: "text-bone [background:rgba(231,226,216,0.08)]",
  warn: "text-text-2 [background:rgba(231,226,216,0.06)]",
  ok: "text-mid [background:rgba(231,226,216,0.05)]",
  neutral: "text-mid [background:rgba(231,226,216,0.05)]",
};

/**
 * Pill — a small mono data-block chip (status, tier, type). Wide-tracked caps,
 * sharp corners, a faint bone wash. Presentational; API preserved from v1.
 */
export function Pill({
  tone = "neutral",
  children,
  className,
}: {
  tone?: Tone;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <span
      className={cx(
        "inline-flex items-center rounded-[3px] px-2 py-0.5 font-mono text-[9.5px] font-medium uppercase leading-none tracking-[0.12em]",
        TONE[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}

/** Tier A reads as signal (priority cadence); tiers B and W recede. */
export function TierPill({ tier }: { tier: "A" | "B" | "W" }) {
  return <Pill tone={tier === "A" ? "signal" : "neutral"}>Tier {tier}</Pill>;
}
