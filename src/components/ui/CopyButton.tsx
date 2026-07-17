"use client";

import { useEffect, useRef, useState } from "react";

/**
 * Copy-to-clipboard button (the one client component in the app — the
 * letter flow's "copy, then go paste into the application" step).
 */
export function CopyButton({
  targetId,
  label = "Copy letter",
}: {
  targetId: string;
  label?: string;
}) {
  const [status, setStatus] = useState<"idle" | "copied" | "error">("idle");
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (resetTimer.current) clearTimeout(resetTimer.current);
    },
    [],
  );

  return (
    <button
      type="button"
      aria-live="polite"
      onClick={async () => {
        const element = document.getElementById(targetId) as HTMLTextAreaElement | null;
        if (!element) {
          setStatus("error");
          return;
        }
        try {
          await navigator.clipboard.writeText(element.value ?? element.textContent ?? "");
          setStatus("copied");
          if (resetTimer.current) clearTimeout(resetTimer.current);
          resetTimer.current = setTimeout(() => setStatus("idle"), 2000);
        } catch {
          setStatus("error");
        }
      }}
      className="rounded-sm border border-signal/40 bg-signal/10 px-4 py-2 text-sm font-medium text-signal transition-colors hover:bg-signal/15"
    >
      {status === "copied" ? "✓ Copied" : status === "error" ? "Copy failed" : label}
    </button>
  );
}
