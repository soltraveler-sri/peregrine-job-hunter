/**
 * PeregrineEmblem — the brand mark: a diving blended wing (the stealth-bomber
 * side-profile, itself a falcon echo) caught mid-stoop. Front mass angles down
 * to the left; the needle tail sweeps up to the right. It carries its own
 * gradients — a cool silver rim, a single sanctioned bronze rim-light on the
 * leading edge, two creases folding a lit upper facet over a shadowed lower one.
 *
 * Ported from the original vector design handoff. Never
 * recolor to a chromatic hue, flatten to a single fill, or flip it (the dive
 * must read down-left). At UI sizes the fine detail compresses to a lit sliver —
 * that is intended. Presentational; a server component (static gradient ids are
 * safe across instances since every emblem is identical).
 */
export function PeregrineEmblem({
  width = 64,
  className,
  title,
}: {
  width?: number;
  className?: string;
  title?: string;
}) {
  const height = Math.round((width * 84) / 202);
  return (
    <svg
      width={width}
      height={height}
      viewBox="14 14 202 84"
      fill="none"
      role={title ? "img" : "presentation"}
      aria-label={title}
      aria-hidden={title ? undefined : true}
      className={className}
      style={{ display: "block", overflow: "visible", flex: "none" }}
    >
      <defs>
        <linearGradient id="pg-emblem-body" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#6A6B62" />
          <stop offset="0.46" stopColor="#3E403C" />
          <stop offset="1" stopColor="#181A1B" />
        </linearGradient>
        <linearGradient id="pg-emblem-upper" x1="0.1" y1="0" x2="0.5" y2="1">
          <stop offset="0" stopColor="#9EA094" />
          <stop offset="0.55" stopColor="#5E615F" stopOpacity="0.55" />
          <stop offset="1" stopColor="#2A2C2C" stopOpacity="0" />
        </linearGradient>
        <linearGradient id="pg-emblem-crease" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="#D8D2C6" stopOpacity="0.2" />
          <stop offset="0.35" stopColor="#F4EEE2" stopOpacity="0.98" />
          <stop offset="1" stopColor="#9A968B" stopOpacity="0.15" />
        </linearGradient>
        <linearGradient id="pg-emblem-toprim" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="#C2A98A" stopOpacity="0.95" />
          <stop offset="0.28" stopColor="#F6F1E6" />
          <stop offset="0.75" stopColor="#D2CCC0" stopOpacity="0.6" />
          <stop offset="1" stopColor="#9A968B" stopOpacity="0.12" />
        </linearGradient>
        <linearGradient id="pg-emblem-lead" x1="0" y1="1" x2="1" y2="0">
          <stop offset="0" stopColor="#B08F66" stopOpacity="0.8" />
          <stop offset="0.6" stopColor="#EADEC8" stopOpacity="0.95" />
          <stop offset="1" stopColor="#F2ECE0" stopOpacity="0.4" />
        </linearGradient>
        <linearGradient id="pg-emblem-botrim" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="#A6855E" stopOpacity="0.8" />
          <stop offset="0.45" stopColor="#DAD4C8" stopOpacity="0.82" />
          <stop offset="1" stopColor="#7C786F" stopOpacity="0.14" />
        </linearGradient>
      </defs>
      <g transform="rotate(-25 110 52)">
        <path
          d="M22,42 C36,27 52,23 66,24.5 C104,28 150,45 196,60 C156,62 96,66 52,65 C35,64 25,60 20.5,55 C17.5,50.5 18,45.5 22,42 Z"
          fill="url(#pg-emblem-body)"
        />
        <path
          d="M24,42 C37,28 53,24 66,25.5 C100,29 140,44 176,57 C150,49 110,41 78,38 C56,36 38,38 24,42 Z"
          fill="url(#pg-emblem-upper)"
        />
        <path
          d="M92,52 C124,53 156,56 192,60"
          stroke="url(#pg-emblem-botrim)"
          strokeWidth="0.7"
          fill="none"
          strokeLinecap="round"
        />
        <path
          d="M176,57 C150,49 110,41 78,38 C60,36.5 44,37.5 30,40.5"
          stroke="url(#pg-emblem-crease)"
          strokeWidth="0.9"
          fill="none"
          strokeLinecap="round"
        />
        <path
          d="M23,41.5 C37,27.5 53,23.5 66,25 C100,28.5 140,43.5 178,57"
          stroke="url(#pg-emblem-toprim)"
          strokeWidth="1.05"
          fill="none"
          strokeLinecap="round"
        />
        <path
          d="M22,42.5 C27.5,34 36.5,29 47,26.5 C39,31 31.5,37 27.5,43.5 C25.5,45.5 22.5,45 22,42.5 Z"
          fill="url(#pg-emblem-lead)"
        />
        <path
          d="M21.5,54.5 C30,59.5 52,63.5 96,64.5 C140,64 170,62 196,60"
          stroke="url(#pg-emblem-botrim)"
          strokeWidth="0.85"
          fill="none"
          strokeLinecap="round"
        />
      </g>
    </svg>
  );
}
