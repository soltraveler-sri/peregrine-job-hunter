import { cx } from "./cx";
import { scoreColor, scoreGlow } from "./temp";

/**
 * ScoreBadge — the enrichment score as a compact Cormorant numeral (DESIGN-V3
 * §4): bone + glow at ≥7, receding below; a tiny mono "FIT" caption. `null`
 * renders "—". The inline/list form of ScoreNumeral. API preserved from v1.
 */
export function ScoreBadge({
  score,
  size = "md",
  className,
}: {
  score: number | null;
  size?: "sm" | "md" | "lg";
  className?: string;
}) {
  const px = { sm: 26, md: 34, lg: 46 }[size];
  return (
    <span
      className={cx("inline-flex flex-col items-center", className)}
      title={score != null ? `${score}/10` : "unscored"}
    >
      <span
        className="font-mono font-light leading-[0.85] tabular-nums"
        style={{
          fontSize: `${px}px`,
          color: scoreColor(score),
          textShadow: scoreGlow(score),
        }}
      >
        {score ?? "—"}
      </span>
      <span className="mt-1 font-mono text-[7.5px] tracking-[0.2em] text-faint">
        FIT
      </span>
    </span>
  );
}
