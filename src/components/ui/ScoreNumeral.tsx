import { cx } from "./cx";
import { scoreColor, scoreGlow, verdict, verdictColor } from "./temp";

/**
 * ScoreNumeral — the enrichment score as a large mono figure (the "instrument"
 * voice: a measured value reads in JetBrains Mono, like the Ops figures). Bone +
 * glow at ≥7, receding below. The hero readout on the opportunity detail and the
 * alert card. `null` renders "—". Presentational.
 */
export function ScoreNumeral({
  score,
  size = 96,
  showMeta = true,
  className,
}: {
  score: number | null;
  /** Pixel font-size of the numeral. */
  size?: number;
  /** Show the mono /10 beneath. */
  showMeta?: boolean;
  className?: string;
}) {
  return (
    <span className={cx("inline-flex flex-col items-center", className)}>
      <span
        className="font-mono font-light leading-none tabular-nums"
        style={{
          fontSize: `${size}px`,
          color: scoreColor(score),
          textShadow: scoreGlow(score),
        }}
      >
        {score ?? "—"}
      </span>
      {showMeta && (
        <span className="mt-2 font-mono text-[7.5px] tracking-[0.2em] text-dim">/ 10</span>
      )}
    </span>
  );
}

/** The mono verdict line: `STRONG · 8/10`, colored by score. */
export function Verdict({ score }: { score: number | null }) {
  return (
    <span
      className="font-mono text-[10.5px] tracking-[0.28em]"
      style={{ color: verdictColor(score) }}
    >
      {verdict(score)}
      {score != null && ` · ${score}/10`}
    </span>
  );
}
