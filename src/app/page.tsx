import Link from "next/link";
import { PeregrineEmblem, Wordmark } from "@/components/brand";
import { Button } from "@/components/ui";

/**
 * Entry surface — the cockpit cold-start (DESIGN-V3 §7). The identity, an
 * italic tagline, a single bone CTA into the instrument, and honest capability
 * readouts. Purely presentational: no data, API, or DB access. The page sits on
 * the raking-light field set by the root body.
 */
export default function Home() {
  return (
    <main className="relative flex min-h-screen flex-col overflow-hidden">
      {/* Top bar */}
      <header className="relative z-10 flex items-center justify-between px-6 py-5 sm:px-10">
        <Wordmark size="md" />
        <span className="flex items-center gap-2.5">
          <span className="pulse signal-glow size-1.5 rounded-full bg-body" />
          <span className="font-mono text-[9.5px] uppercase tracking-[0.2em] text-muted">
            Sensor live
          </span>
        </span>
      </header>

      {/* Hero */}
      <section className="relative z-10 flex flex-1 flex-col items-center justify-center px-6 text-center">
        <PeregrineEmblem width={150} className="mb-10" />

        <p className="mb-6 font-mono text-[10px] uppercase tracking-[0.34em] text-dim">
          Autonomous role intercept
        </p>

        <h1 className="max-w-3xl font-serif text-5xl font-medium leading-[1.06] text-platinum sm:text-6xl">
          Watch the whole field.
          <br />
          <span className="italic text-mid">Strike the instant it fits.</span>
        </h1>

        <p className="mt-7 max-w-xl text-balance text-sm leading-relaxed text-mid sm:text-[15px]">
          Peregrine patrols the boards from altitude, scores every posting
          against your criteria, and puts the few worth your time on your phone
          in minutes — pre-scored, with a rationale. You apply. It hunts.
        </p>

        <Button href="/intercepts" variant="primary" className="mt-9 px-7 py-3">
          Enter the cockpit →
        </Button>

        <hr className="horizon my-12 w-full max-w-2xl" />

        {/* Capability readouts — honest, not fabricated metrics */}
        <dl className="grid w-full max-w-2xl grid-cols-2 gap-x-8 gap-y-6 text-left sm:grid-cols-4">
          <Readout label="Detection" value="poll + 2 min" />
          <Readout label="Surfaces" value="GH · Lever · Ashby" />
          <Readout label="Cadence" value="10 min / Tier-A" />
          <Readout label="Decision" value="Human-in-loop" />
        </dl>
      </section>

      {/* Footer */}
      <footer className="relative z-10 flex flex-col items-center justify-between gap-3 px-6 py-5 sm:flex-row sm:px-10">
        <span className="tlm">Private console · single-user instrument</span>
        <a
          href="/api/health"
          className="font-mono text-xs text-faint underline-offset-4 transition-colors hover:text-mid hover:underline"
        >
          /api/health
        </a>
      </footer>
    </main>
  );
}

function Readout({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-1.5">
      <dt className="tlm">{label}</dt>
      <dd className="font-mono text-sm tabular-nums text-body">{value}</dd>
    </div>
  );
}
