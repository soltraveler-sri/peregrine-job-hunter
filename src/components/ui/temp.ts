/**
 * The signal temperature ramp (DESIGN-V3 §2) as a TS helper so every surface —
 * the Intercepts kanban, the Ops pipeline + health register, the poll-runs log —
 * computes a tier's text / dot / surface the same way. Returns CSS `var(--pg-*)`
 * strings for use in inline `style`. Negative states (failing/stale) are
 * rendered as the `hot` tier (bone brightness), never a warning hue.
 */
export type Temp = "dormant" | "stirring" | "active" | "hot";

export const TEMP_RANK: Record<Temp, number> = {
  dormant: 0,
  stirring: 1,
  active: 2,
  hot: 3,
};

export interface TempMeta {
  text: string;
  sub: string;
  dot: string;
  dotGlow: string;
  bg: string;
  shadow: string;
  wash: string;
  glow: string;
  label: string;
  rank: number;
}

export function tempMeta(t: Temp): TempMeta {
  const n = TEMP_RANK[t];
  return {
    text: `var(--pg-t${n}-text)`,
    sub: `var(--pg-t${n}-sub)`,
    dot: `var(--pg-t${n}-dot)`,
    bg: `var(--pg-t${n}-bg)`,
    shadow: `var(--pg-t${n}-shadow)`,
    wash: `var(--pg-t${n}-wash)`,
    dotGlow: t === "hot" ? "var(--pg-dot-glow-hot)" : "none",
    glow: t === "hot" ? "var(--pg-t3-glow)" : "0 0 0 rgba(0,0,0,0)",
    label: t.toUpperCase(),
    rank: n,
  };
}

/** The score numeral's color + glow: bone+glow at ≥7, body at ≥5, dim below. */
export function scoreColor(n: number | null): string {
  if (n == null) return "var(--color-dim)";
  return n >= 7 ? "var(--color-bone)" : n >= 5 ? "var(--color-mid)" : "var(--color-dim)";
}
export function scoreGlow(n: number | null): string {
  return n != null && n >= 7 ? "var(--pg-score-glow)" : "none";
}
export function verdict(n: number | null): string {
  if (n == null) return "UNSCORED";
  return n >= 9 ? "EXCEPTIONAL" : n >= 7 ? "STRONG" : n >= 5 ? "MODERATE" : "LOW";
}
export function verdictColor(n: number | null): string {
  if (n == null) return "var(--color-dim)";
  return n >= 7 ? "var(--color-platinum)" : n >= 5 ? "var(--color-mid)" : "var(--color-dim)";
}
