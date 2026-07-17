"use client";

import { useEffect, useRef } from "react";
import { cx } from "./cx";

/**
 * A textarea that grows to fit its content — no internal scroll, no text above
 * or below the fold. Height tracks scrollHeight on mount and on every input; a
 * CSS `min-h-*` (passed via className) floors short/empty content and survives
 * being revealed from a collapsed <details>. Otherwise a drop-in <textarea>:
 * `name`, `defaultValue`, `placeholder`, `rows` (SSR initial estimate) all pass
 * through, so server actions read it unchanged.
 */
export function AutoGrowTextarea({
  className,
  onInput,
  ...rest
}: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  const ref = useRef<HTMLTextAreaElement>(null);

  const fit = () => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  };

  useEffect(() => {
    fit();
    const onResize = () => fit();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  return (
    <textarea
      ref={ref}
      onInput={(e) => {
        fit();
        onInput?.(e);
      }}
      className={cx("resize-none overflow-hidden", className)}
      {...rest}
    />
  );
}
