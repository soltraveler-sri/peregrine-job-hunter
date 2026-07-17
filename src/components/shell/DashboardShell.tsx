import Link from "next/link";
import { Wordmark } from "@/components/brand";
import { cx } from "@/components/ui";

/**
 * The operator shell (DESIGN-V3 §3): a fixed top bar — wordmark + emblem left,
 * center nav, system status right, bottom edge a fading light-rule — over a
 * centered content column carrying the title row and the surface's console.
 * Replaces the old left-rail instrument shell. Live `pollAgeMinutes` drives the
 * breathing status dot exactly as before.
 */

export type DashboardSegment =
  | "intercepts"
  | "watchlist"
  | "letters"
  | "settings"
  | "ops";

/**
 * Nav is built per-request in a server component. The public order is
 * INTERCEPTS · WATCHLIST · LETTERS · SETTINGS · OPS.
 */
function navItems(): { seg: DashboardSegment; label: string; href: string }[] {
  return [
    { seg: "intercepts", label: "Intercepts", href: "/intercepts" },
    { seg: "watchlist", label: "Watchlist", href: "/watchlist" },
    { seg: "letters", label: "Letters", href: "/letters" },
    { seg: "settings", label: "Settings", href: "/settings" },
    { seg: "ops", label: "Ops", href: "/ops" },
  ];
}

export function DashboardShell({
  active,
  title,
  count,
  sub,
  pollAgeMinutes,
  status,
  headerRight,
  titleRowSticky = false,
  children,
}: {
  active: DashboardSegment;
  title: string;
  /** Mono sub-caption under the title (e.g. "29 IN VIEW"). */
  count?: string;
  /** Alias for `count`, semantically the title's sub-caption. */
  sub?: string;
  /** null = no completed run yet */
  pollAgeMinutes: number | null;
  /** Override the right-of-header status node (defaults to the live sensor). */
  status?: React.ReactNode;
  /** Right-aligned title-row slot — tabs / toggles / readouts. */
  headerRight?: React.ReactNode;
  /** Keep the title row and its controls visible while this surface scrolls. */
  titleRowSticky?: boolean;
  children: React.ReactNode;
}) {
  const subCaption = sub ?? count;
  return (
    <div className="relative flex min-h-screen flex-col">
      <AppHeader active={active} pollAgeMinutes={pollAgeMinutes} status={status} />

      <div className="flex flex-1 justify-center overflow-x-hidden px-5 pb-14 pt-5 sm:px-8">
        <div className="w-full max-w-[1320px]">
          <div
            className={cx(
              "mb-5 flex flex-wrap items-end gap-x-6 gap-y-3",
              titleRowSticky && "sticky top-0 z-20 -mx-2 px-2 py-3",
            )}
            style={
              titleRowSticky
                ? {
                    background:
                      "linear-gradient(180deg, rgba(14,15,16,0.98), rgba(14,15,16,0.92))",
                  }
                : undefined
            }
          >
            <div className="flex flex-col gap-1.5">
              <h1 className="font-serif text-[27px] font-medium leading-none text-platinum">
                {title}
              </h1>
              {subCaption && (
                <span className="font-mono text-[9px] uppercase leading-none tracking-[0.2em] text-dim">
                  {subCaption}
                </span>
              )}
            </div>
            <div className="ml-auto flex items-end gap-5">
              {headerRight}
              <div className="hidden flex-col items-end gap-1.5 sm:flex">
                <span className="font-mono text-[11px] tracking-[0.04em] text-mid">
                  {pollAgeMinutes === null ? (
                    "no poll runs yet"
                  ) : (
                    <>
                      last poll ·{" "}
                      <span className="text-body">
                        {pollAgeMinutes < 1 ? "<1" : Math.round(pollAgeMinutes)}m
                      </span>{" "}
                      ago
                    </>
                  )}
                </span>
                <LogoutLink />
              </div>
            </div>
          </div>

          {children}
        </div>
      </div>
    </div>
  );
}

function AppHeader({
  active,
  pollAgeMinutes,
  status,
}: {
  active: DashboardSegment;
  pollAgeMinutes: number | null;
  status?: React.ReactNode;
}) {
  const sensorLive = pollAgeMinutes !== null && pollAgeMinutes <= 30;
  return (
    <header className="relative z-20 flex h-[60px] flex-none items-center gap-4 px-6 sm:px-8">
      <div
        className="pointer-events-none absolute inset-x-6 bottom-0 h-px sm:inset-x-8"
        style={{ background: "var(--pg-header-rule)" }}
      />
      <Link href="/" className="flex w-[300px] shrink-0 items-center">
        <Wordmark size="md" />
      </Link>

      <nav className="hidden flex-1 items-center justify-center gap-9 md:flex">
        {navItems().map((item) => {
          const on = item.seg === active;
          return (
            <Link
              key={item.seg}
              href={item.href}
              aria-current={on ? "page" : undefined}
              className={cx(
                "font-mono text-[10px] uppercase tracking-[0.3em] transition-colors",
                on ? "text-platinum" : "text-dim hover:text-mid",
              )}
            >
              {item.label}
            </Link>
          );
        })}
      </nav>

      <div className="ml-auto flex w-auto shrink-0 items-center justify-end gap-2.5 md:w-[300px]">
        {status ?? <DefaultStatus sensorLive={sensorLive} pollAgeMinutes={pollAgeMinutes} />}
      </div>
    </header>
  );
}

function DefaultStatus({
  sensorLive,
  pollAgeMinutes,
}: {
  sensorLive: boolean;
  pollAgeMinutes: number | null;
}) {
  const caption = sensorLive
    ? "SYSTEM ACTIVE"
    : pollAgeMinutes === null
      ? "NO RUNS YET"
      : "IDLE · OUTSIDE WINDOW";
  return (
    <>
      <span
        className={cx(
          "size-1.5 shrink-0 rounded-full",
          sensorLive ? "bg-body pulse signal-glow" : "border border-dim bg-transparent",
        )}
      />
      <span className="hidden whitespace-nowrap font-mono text-[9.5px] tracking-[0.2em] text-muted sm:inline">
        {caption}
      </span>
    </>
  );
}

function LogoutLink() {
  return (
    <form action="/api/logout" method="post">
      <button
        type="submit"
        className="font-mono text-[9px] uppercase tracking-[0.2em] text-faint transition-colors hover:text-mid"
      >
        End session
      </button>
    </form>
  );
}
