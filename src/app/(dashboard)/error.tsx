"use client";

import { useEffect } from "react";
import { Button } from "@/components/ui";

/** Visible recovery for unexpected dashboard render/data failures. */
export default function DashboardError({
  error,
  unstable_retry,
}: {
  error: Error & { digest?: string };
  unstable_retry: () => void;
}) {
  useEffect(() => {
    console.error("Dashboard request failed", error);
  }, [error]);

  return (
    <main className="flex min-h-screen items-center justify-center px-6">
      <section className="facet w-full max-w-lg p-7">
        <p className="font-mono text-[9px] uppercase tracking-[0.2em] text-bone">
          Request failed
        </p>
        <h1 className="mt-2 font-serif text-2xl text-platinum">
          The dashboard could not confirm that operation.
        </h1>
        <p className="mt-3 text-sm leading-relaxed text-mid">
          No success is being claimed. Retry the current surface; if the failure repeats, reload
          before submitting the action again.
        </p>
        {error.digest && (
          <p className="mt-3 font-mono text-[10px] text-faint">reference · {error.digest}</p>
        )}
        <Button variant="ghost" onClick={unstable_retry} className="mt-5">
          Try again
        </Button>
      </section>
    </main>
  );
}
