import { PeregrineEmblem } from "./PeregrineEmblem";

/**
 * Wordmark — the `PEREGRINE` lockup: Cormorant, wide-tracked, platinum, with the
 * diving-wing emblem immediately to its right (the handoff app-shell left
 * cluster). Presentational only. `size` scales the type + emblem together.
 */
export function Wordmark({
  size = "md",
  className = "",
}: {
  size?: "sm" | "md" | "lg";
  className?: string;
}) {
  const dims = {
    sm: { text: "text-[17px]", emblem: 56, gap: "gap-3" },
    md: { text: "text-[20px]", emblem: 64, gap: "gap-3.5" },
    lg: { text: "text-[26px]", emblem: 84, gap: "gap-4" },
  }[size];

  return (
    <span className={`inline-flex items-center ${dims.gap} ${className}`}>
      <span
        className={`font-serif font-normal ${dims.text} uppercase text-platinum`}
        style={{ letterSpacing: "0.35em" }}
      >
        Peregrine
      </span>
      <PeregrineEmblem width={dims.emblem} />
    </span>
  );
}
