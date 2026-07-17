"use client";

import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import Link from "next/link";
import { cx, tempMeta, scoreColor, scoreGlow, TEMP_RANK, type Temp } from "@/components/ui";
import {
  type Opportunity,
  type TrackStatus,
  funnelStage,
  opportunityTemp,
  statusLabel,
  FIT_TIERS,
  FUNNEL_STAGES,
  TEMP_ORDER,
} from "./opportunity";
import {
  createTrackedApplication,
  updateTrackedApplication,
  setManualTrackStatus,
  setJobTrackStatus,
  deleteTrackedApplication,
} from "./tracker-actions";
import { SteeringFacts } from "./SteeringFacts";
import {
  buildInteractiveInterceptFacts,
  type InterceptsLayout,
  type InterceptsLedgerFilters,
  type InterceptsView,
} from "./intercepts-facts";

/**
 * The Intercepts board (DESIGN-V3 §5). The kanban is the default, core view —
 * three layouts (Sweep / Funnel / Strata) over the same opportunities. Sweep
 * groups by state of attention (the default); Funnel is the application
 * tracker; Strata bands by fit. A secondary Ledger tab holds the dense
 * power-filter. Client-side state means layout/tab switches are instant and
 * every return to the surface resets to the kanban. Cards open the detail.
 */

type View = InterceptsView;
type Layout = InterceptsLayout;

const LAYOUTS: { key: Layout; label: string; tagline: string }[] = [
  { key: "sweep", label: "Sweep", tagline: "states of attention" },
  { key: "funnel", label: "Funnel", tagline: "applications tracked" },
  { key: "strata", label: "Strata", tagline: "priority as depth" },
];

/** Per-temperature top-sheen sliver brightness (handoff WatchCard). */
const SHEEN: Record<Temp, string> = {
  dormant: "transparent",
  stirring: "rgba(231,226,216,0.05)",
  active: "rgba(231,226,216,0.09)",
  hot: "rgba(231,226,216,0.5)",
};

export function InterceptsBoard({
  opportunities,
  manual,
  feedAdapters,
  steeringSnapshot,
}: {
  opportunities: Opportunity[];
  manual: Opportunity[];
  feedAdapters: { id: string; label: string }[];
  steeringSnapshot: Record<string, unknown>;
}) {
  const [view, setView] = useState<View>("kanban");
  const [layout, setLayout] = useState<Layout>("sweep");
  const [creating, setCreating] = useState(false);
  const [justAdded, setJustAdded] = useState(false);
  const justAddedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [ledgerFilters, setLedgerFilters] = useState<Filters>(EMPTY_FILTERS);
  const liveSteeringSnapshot = useMemo(
    () => buildInteractiveInterceptFacts(steeringSnapshot, view, layout, ledgerFilters),
    [layout, ledgerFilters, steeringSnapshot, view],
  );

  useEffect(
    () => () => {
      if (justAddedTimer.current) clearTimeout(justAddedTimer.current);
    },
    [],
  );

  return (
    <div className="flex flex-col">
      <SteeringFacts snapshot={liveSteeringSnapshot} />
      {/* Control strip — layout tabs (kanban) + the view toggle */}
      <div className="mb-4 flex flex-wrap items-end gap-x-5 gap-y-3">
        {view === "kanban" && (
          <div className="flex gap-1">
            {LAYOUTS.map((l) => {
              const on = l.key === layout;
              return (
                <button
                  key={l.key}
                  type="button"
                  onClick={() => setLayout(l.key)}
                  className="relative flex cursor-pointer flex-col items-center gap-2 px-4 pb-3 pt-1.5"
                  title={l.tagline}
                >
                  <span
                    className={cx(
                      "whitespace-nowrap font-serif text-[19px] italic transition-colors",
                      on ? "text-platinum" : "text-dim hover:text-mid",
                    )}
                  >
                    {l.label}
                  </span>
                  <span
                    className="absolute inset-x-3.5 bottom-0 h-[1.5px]"
                    style={{
                      background: on
                        ? "linear-gradient(90deg,transparent,var(--color-body),transparent)"
                        : "transparent",
                    }}
                  />
                </button>
              );
            })}
          </div>
        )}
        <div className="ml-auto flex items-center gap-3">
          {justAdded && (
            <span className="font-mono text-[9px] uppercase tracking-[0.14em] text-faint">
              ✓ Added to the Funnel
            </span>
          )}
          {view === "kanban" && (
            <CreateJobButton
              onClick={() => {
                setJustAdded(false);
                setCreating(true);
              }}
            />
          )}
          <Segmented
            value={view}
            onChange={(v) => setView(v as View)}
            options={[
              ["kanban", "Kanban"],
              ["ledger", "Ledger"],
            ]}
          />
        </div>
      </div>

      {view === "kanban" ? (
        <section className="facet relative overflow-hidden">
          <div className="sheen" />
          <div className="relative h-[68vh] min-h-[520px]">
            {layout === "sweep" && <Sweep opportunities={opportunities} />}
            {layout === "funnel" && <Funnel opportunities={opportunities} manual={manual} />}
            {layout === "strata" && <Strata opportunities={opportunities} />}
          </div>
        </section>
      ) : (
        <Ledger
          opportunities={opportunities}
          feedAdapters={feedAdapters}
          filters={ledgerFilters}
          onFiltersChange={setLedgerFilters}
        />
      )}

      {/* Board-level create popover for every kanban layout. Writes only to the
          isolated tracked_applications table — see tracker-actions.ts. */}
      {creating && (
        <JobFormPopover
          mode="create"
          onSaved={() => {
            // Manual cards render only on the Funnel. Keep the creation result
            // visible by landing on that layout after any board-level save.
            setView("kanban");
            setLayout("funnel");
            setJustAdded(true);
            if (justAddedTimer.current) clearTimeout(justAddedTimer.current);
            justAddedTimer.current = setTimeout(() => setJustAdded(false), 2600);
          }}
          onClose={() => setCreating(false)}
        />
      )}
    </div>
  );
}

/** The shared "+ Create job" affordance in the control strip. */
function CreateJobButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="cursor-pointer rounded-[4px] px-3 py-1.5 font-mono text-[9.5px] uppercase tracking-[0.15em] text-body transition-colors hover:text-platinum"
      style={{
        background: "rgba(231,226,216,0.06)",
        border: "1px solid rgba(231,226,216,0.14)",
      }}
    >
      + Create job
    </button>
  );
}

// ---------------------------------------------------------------------------
// Cards
// ---------------------------------------------------------------------------

function OppCard({ o }: { o: Opportunity }) {
  const t = opportunityTemp(o);
  const m = tempMeta(t);
  const bright = t === "hot";

  return (
    <Link
      href={`/jobs/${o.id}`}
      className="relative block shrink-0 overflow-hidden rounded-[10px] transition-transform duration-200 hover:-translate-y-px"
      style={{ background: m.bg, boxShadow: `${m.shadow}, ${m.glow}` }}
    >
      <span
        className="absolute inset-x-3.5 top-0 h-px"
        style={{ background: `linear-gradient(90deg,transparent,${SHEEN[t]},transparent)` }}
      />
      <div className="p-3.5">
        <div className="flex items-center gap-2.5">
          <Dot color={m.dot} glow={m.dotGlow} size={6} />
          <span
            className="min-w-0 flex-1 truncate font-sans text-[14px] font-medium"
            style={{ color: m.text }}
          >
            {o.title}
          </span>
          <Numeral score={o.score} size={20} />
        </div>
        <div
          className="mt-2 truncate font-mono text-[9.5px] tracking-[0.02em]"
          style={{ color: m.sub }}
        >
          {o.company}&nbsp;·&nbsp;{o.workplace}
        </div>
        <div className="my-2.5 h-px" style={{ background: "rgba(255,255,255,0.05)" }} />
        <div className="flex items-center justify-between gap-2">
          <span className="font-mono text-[9.5px]" style={{ color: m.sub }}>
            ◊ {o.postedAgo}
          </span>
          <span
            className="font-mono text-[9.5px] tracking-[0.06em]"
            style={{ color: bright ? "var(--color-platinum-2)" : m.sub }}
          >
            {statusLabel(o)}
          </span>
        </div>
      </div>
    </Link>
  );
}

function Dot({ color, glow, size }: { color: string; glow: string; size: number }) {
  return (
    <span
      className="shrink-0 rounded-full"
      style={{ width: size, height: size, background: color, boxShadow: glow }}
    />
  );
}

/** A compact Cormorant score numeral for cards. */
function Numeral({ score, size }: { score: number | null; size: number }) {
  return (
    <span
      className="font-mono font-light leading-none tabular-nums"
      style={{ fontSize: size, color: scoreColor(score), textShadow: scoreGlow(score) }}
    >
      {score ?? "—"}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Layouts
// ---------------------------------------------------------------------------

function ColumnHeader({ temp, count }: { temp: Temp; count: number }) {
  const m = tempMeta(temp);
  return (
    <div className="flex flex-none items-center gap-2.5 px-3 pb-3 pt-3">
      <Dot color={m.dot} glow={m.dotGlow} size={7} />
      <span
        className="font-mono text-[9.5px] uppercase tracking-[0.25em]"
        style={{ color: m.text }}
      >
        {m.label}
      </span>
      <span className="flex-1" />
      <span className="font-mono text-[9.5px] text-dim">{count}</span>
    </div>
  );
}

/**
 * Sweep (V6.75 §A, formerly "Drift") — the default board. Four equal columns,
 * one per state of attention (dormant → hot), signal flowing right.
 */
function Sweep({ opportunities }: { opportunities: Opportunity[] }) {
  const byTemp = useGroups(opportunities);
  return (
    <div className="absolute inset-0 flex gap-4 p-5">
      {TEMP_ORDER.map((t) => {
        const m = tempMeta(t);
        const items = byTemp[t];
        return (
          <div
            key={t}
            className="flex min-w-0 flex-1 flex-col rounded-[10px]"
            style={{ background: `linear-gradient(180deg, ${m.wash}, transparent 64%)` }}
          >
            <ColumnHeader temp={t} count={items.length} />
            <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-2 pb-3.5">
              {items.map((o) => (
                <OppCard key={o.id} o={o} />
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function Strata({ opportunities }: { opportunities: Opportunity[] }) {
  const lanes = useMemo(
    () =>
      FIT_TIERS.map((tier) => ({
        tier,
        items: opportunities
          .filter((o) => tier.test(o.score))
          .sort(
            (a, b) =>
              TEMP_RANK[opportunityTemp(b)] - TEMP_RANK[opportunityTemp(a)] ||
              (b.score ?? 0) - (a.score ?? 0),
          ),
      })),
    [opportunities],
  );
  return (
    <div className="absolute inset-0 flex flex-col p-2">
      {lanes.map(({ tier, items }, i) => {
        const headColor =
          i === 0
            ? "var(--color-platinum-2)"
            : i === 1
              ? "var(--color-mid)"
              : "var(--color-dim)";
        const accent =
          i === 0
            ? "rgba(231,226,216,0.5)"
            : i === 1
              ? "rgba(231,226,216,0.22)"
              : "rgba(231,226,216,0.1)";
        const wash =
          i === 0
            ? "linear-gradient(90deg, rgba(231,226,216,0.04), rgba(231,226,216,0.012) 55%, transparent)"
            : i === 1
              ? "linear-gradient(90deg, rgba(231,226,216,0.02), rgba(231,226,216,0.005) 55%, transparent)"
              : "linear-gradient(90deg, rgba(231,226,216,0.008), transparent 55%)";
        return (
          <div
            key={tier.key}
            className="relative flex min-h-0 flex-1 items-center gap-5 px-5"
            style={{ background: wash }}
          >
            <span
              className="absolute inset-x-5 bottom-0 h-px"
              style={{ background: "var(--pg-rule-h)" }}
            />
            <div className="flex w-[124px] flex-none flex-col gap-1.5">
              <span
                className="font-mono text-[9.5px] uppercase tracking-[0.22em]"
                style={{ color: headColor }}
              >
                {tier.label}
              </span>
              <span className="font-mono text-[9px] text-dim">{items.length} roles</span>
              <span className="h-px w-[30px]" style={{ background: accent }} />
            </div>
            <div className="flex min-w-0 flex-1 gap-3 overflow-x-auto py-2">
              {items.map((o) => (
                <div key={o.id} className="w-[208px] flex-none">
                  <OppCard o={o} />
                </div>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function useGroups(opportunities: Opportunity[]) {
  return useMemo(() => {
    const groups: Record<Temp, Opportunity[]> = {
      dormant: [],
      stirring: [],
      active: [],
      hot: [],
    };
    for (const o of opportunities) groups[opportunityTemp(o)].push(o);
    for (const t of TEMP_ORDER) {
      groups[t].sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || a.ageMin - b.ageMin);
    }
    return groups;
  }, [opportunities]);
}

// ---------------------------------------------------------------------------
// Funnel (the application tracker — 5-stage funnel over manual + filed jobs)
//
// The ONLY interactive/mutating layout. Columns are the application stages; a
// card is either a manually-added entry (origin "manual") or a pipeline job
// the operator filed via jobs.track_status. Every write goes through the
// isolated tracker-actions — the pipeline is never touched.
// ---------------------------------------------------------------------------

const MANUAL_PREFIX = "manual:";

const FUNNEL_INPUT =
  "w-full rounded-[4px] border border-hairline-2 bg-black/40 px-2.5 py-2 font-sans text-[13px] text-body outline-none placeholder:text-faint focus:border-[rgba(231,226,216,0.32)]";

function Funnel({
  opportunities,
  manual,
}: {
  opportunities: Opportunity[];
  manual: Opportunity[];
}) {
  const [editing, setEditing] = useState<Opportunity | null>(null);

  const groups = useMemo(() => {
    const g: Record<TrackStatus, Opportunity[]> = {
      saved: [],
      applied: [],
      interviewing: [],
      offer: [],
      rejected: [],
    };
    // Funnel membership reconciles both status systems via funnelStage (§B):
    // explicit trackStatus, else any real application (status "applied"). Manual
    // cards always carry a stage. Untracked, unapplied pipeline jobs are absent.
    for (const o of opportunities) {
      const stage = funnelStage(o);
      if (stage) g[stage].push(o);
    }
    for (const o of manual) {
      const stage = funnelStage(o);
      if (stage) g[stage].push(o);
    }
    for (const s of FUNNEL_STAGES) g[s.key].sort((a, b) => a.ageMin - b.ageMin);
    return g;
  }, [opportunities, manual]);

  const total = FUNNEL_STAGES.reduce((n, s) => n + groups[s.key].length, 0);

  return (
    <div className="absolute inset-0 flex flex-col">
      <div className="flex flex-none items-center gap-3 px-5 pb-1 pt-4">
        <span className="font-mono text-[9.5px] uppercase tracking-[0.25em] text-mid">
          Application funnel
        </span>
        <span className="font-mono text-[8px] uppercase tracking-[0.15em] text-faint">
          {total} tracked
        </span>
      </div>

      <div className="flex min-h-0 flex-1 gap-3.5 p-5 pt-3">
        {FUNNEL_STAGES.map((stage) => {
          const items = groups[stage.key];
          return (
            <div
              key={stage.key}
              className="flex min-w-0 flex-1 flex-col rounded-[10px]"
              style={{
                background: "linear-gradient(180deg, rgba(231,226,216,0.022), transparent 64%)",
              }}
            >
              <div className="flex flex-none items-center gap-2.5 px-3 pb-3 pt-3">
                <span className="font-mono text-[9.5px] uppercase tracking-[0.22em] text-mid">
                  {stage.label}
                </span>
                <span className="flex-1" />
                <span className="font-mono text-[9.5px] text-dim">{items.length}</span>
              </div>
              <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-2 pb-3.5">
                {items.length === 0 ? (
                  <p className="px-1 pt-1 font-mono text-[9px] text-faint">—</p>
                ) : (
                  items.map((o) => <FunnelCard key={o.id} o={o} onEdit={() => setEditing(o)} />)
                )}
              </div>
            </div>
          );
        })}
      </div>

      {editing && (
        <JobFormPopover mode="edit" initial={editing} onClose={() => setEditing(null)} />
      )}
    </div>
  );
}

function FunnelCard({ o, onEdit }: { o: Opportunity; onEdit: () => void }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const isManual = o.origin === "manual";
  const manualId = isManual ? o.id.slice(MANUAL_PREFIX.length) : null;

  function move(next: string) {
    const fd = new FormData();
    fd.set("status", next);
    if (isManual) {
      if (!manualId || next === "none") return; // manual cards delete, never untrack
      fd.set("id", manualId);
      setError(null);
      start(async () => {
        try {
          await setManualTrackStatus(fd);
        } catch {
          setError("Stage change failed. Reload and try again.");
        }
      });
    } else {
      fd.set("jobId", o.id);
      setError(null);
      start(async () => {
        try {
          await setJobTrackStatus(fd);
        } catch {
          setError("Stage change failed. Reload and try again.");
        }
      });
    }
  }

  function remove() {
    if (!manualId) return;
    const fd = new FormData();
    fd.set("id", manualId);
    setError(null);
    start(async () => {
      try {
        await deleteTrackedApplication(fd);
      } catch {
        setError("Delete failed. The card is still tracked.");
      }
    });
  }

  // The card sits in a stage column already; its select mirrors the *derived*
  // stage (§B) so a real application filed as "applied" shows Applied, not the
  // null-trackStatus default. Untrack is meaningless for a real application
  // (it stays applied) — only offer it for explicitly-filed, non-applied jobs.
  const stage = funnelStage(o);
  const canUntrack = !isManual && o.status !== "applied";

  return (
    <div
      className={cx(
        "relative shrink-0 overflow-hidden rounded-[10px] transition-opacity",
        pending && "opacity-50",
      )}
      style={{
        background: "rgba(231,226,216,0.045)",
        boxShadow: "inset 0 0 0 1px rgba(231,226,216,0.07)",
      }}
    >
      <span
        className="absolute inset-x-3.5 top-0 h-px"
        style={{ background: "linear-gradient(90deg,transparent,rgba(231,226,216,0.09),transparent)" }}
      />
      <div className="p-3">
        <div className="flex items-center gap-2.5">
          {isManual ? (
            <button
              type="button"
              onClick={onEdit}
              title="Edit"
              className="min-w-0 flex-1 truncate text-left font-sans text-[14px] font-medium text-body transition-colors hover:text-platinum"
            >
              {o.title}
            </button>
          ) : (
            <Link
              href={`/jobs/${o.id}`}
              className="min-w-0 flex-1 truncate font-sans text-[14px] font-medium text-body transition-colors hover:text-platinum"
            >
              {o.title}
            </Link>
          )}
          {isManual ? (
            <span className="shrink-0 font-mono text-[7.5px] uppercase tracking-[0.16em] text-faint">
              manual
            </span>
          ) : (
            <Numeral score={o.score} size={16} />
          )}
        </div>
        <div className="mt-2 truncate font-mono text-[9.5px] tracking-[0.02em] text-dim">
          {o.company || "—"}
        </div>
        <div className="my-2.5 h-px" style={{ background: "rgba(255,255,255,0.05)" }} />
        <div className="flex items-center gap-1.5">
          <StageSelect
            value={stage}
            canUntrack={canUntrack}
            onChange={move}
            disabled={pending}
          />
          {isManual && (
            <button
              type="button"
              onClick={remove}
              disabled={pending}
              title="Delete"
              className="shrink-0 cursor-pointer rounded-[3px] px-1.5 py-1 font-mono text-[10px] text-faint transition-colors hover:text-body"
            >
              ✕
            </button>
          )}
        </div>
        {error && (
          <p role="alert" className="mt-2 font-mono text-[9px] leading-relaxed text-bone">
            {error}
          </p>
        )}
      </div>
    </div>
  );
}

function StageSelect({
  value,
  canUntrack,
  onChange,
  disabled,
}: {
  value: TrackStatus | null;
  canUntrack: boolean;
  onChange: (next: string) => void;
  disabled?: boolean;
}) {
  return (
    <select
      value={value ?? "saved"}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
      title="Move stage"
      className="min-w-0 flex-1 cursor-pointer rounded-[3px] border border-hairline-2 bg-black/40 px-1.5 py-1 font-mono text-[9px] uppercase tracking-[0.1em] text-mid outline-none focus:border-[rgba(231,226,216,0.32)]"
    >
      {FUNNEL_STAGES.map((s) => (
        <option key={s.key} value={s.key}>
          {s.label}
        </option>
      ))}
      {canUntrack && <option value="none">— Untrack</option>}
    </select>
  );
}

function JobFormPopover({
  mode,
  initial,
  onSaved,
  onClose,
}: {
  mode: "create" | "edit";
  initial?: Opportunity;
  /** Called after a successful write (not on cancel) — powers the confirmation. */
  onSaved?: () => void;
  onClose: () => void;
}) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  // Controlled values: React 19 resets uncontrolled fields once a form action
  // settles, which wiped the operator's input on a FAILED save. Controlled
  // fields keep the draft alongside the inline error.
  const [title, setTitle] = useState(initial?.title ?? "");
  const [company, setCompany] = useState(initial?.company ?? "");
  const [stage, setStage] = useState<string>(initial?.trackStatus ?? "saved");
  const [description, setDescription] = useState(initial?.description ?? "");

  async function submit(fd: FormData) {
    if (mode === "edit" && initial) fd.set("id", initial.id.slice(MANUAL_PREFIX.length));
    start(async () => {
      // A failed server action must be LOUD, not swallowed: with the old
      // fire-and-close flow, a stale tab after a redeploy (server-action ID
      // mismatch) or any server error looked exactly like success with a
      // vanishing card (2026-07-11 user report: creates silently lost).
      try {
        if (mode === "create") await createTrackedApplication(fd);
        else await updateTrackedApplication(fd);
      } catch {
        setError(
          `Save failed — ${mode === "create" ? "nothing was created" : "your changes were not saved"}. If the site was redeployed since this page loaded, reload and try again.`,
        );
        return; // keep the popover (and the user's input) open
      }
      onSaved?.();
      onClose();
    });
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ background: "rgba(0,0,0,0.62)" }}
      onClick={onClose}
    >
      <div
        className="w-full max-w-[440px] rounded-[12px] p-6"
        onClick={(e) => e.stopPropagation()}
        style={{
          background: "rgba(18,15,13,0.98)",
          border: "1px solid rgba(231,226,216,0.12)",
          boxShadow: "0 24px 80px rgba(0,0,0,0.6)",
        }}
      >
        <div className="mb-4 flex items-center gap-3">
          <span className="font-serif text-[19px] italic text-platinum">
            {mode === "create" ? "Create job" : "Edit job"}
          </span>
          <span className="flex-1" />
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer font-mono text-[12px] text-faint transition-colors hover:text-body"
          >
            ✕
          </button>
        </div>
        <form action={submit} className="flex flex-col gap-3.5">
          {error && (
            <p
              role="alert"
              className="rounded-[4px] px-3 py-2 font-mono text-[10px] leading-relaxed tracking-[0.06em] text-warn [border:1px_solid_rgba(188,183,172,0.35)]"
            >
              {error}
            </p>
          )}
          <FunnelField label="Job title">
            <input
              name="title"
              required
              autoFocus
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Product Manager"
              className={FUNNEL_INPUT}
            />
          </FunnelField>
          <FunnelField label="Company">
            <input
              name="company"
              value={company}
              onChange={(e) => setCompany(e.target.value)}
              placeholder="Acme"
              className={FUNNEL_INPUT}
            />
          </FunnelField>
          <FunnelField label="Status">
            <select
              name="status"
              value={stage}
              onChange={(e) => setStage(e.target.value)}
              className={FUNNEL_INPUT}
            >
              {FUNNEL_STAGES.map((s) => (
                <option key={s.key} value={s.key}>
                  {s.label}
                </option>
              ))}
            </select>
          </FunnelField>
          <FunnelField label="Description (optional)">
            <textarea
              name="description"
              rows={4}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Notes, link, JD…"
              className={cx(FUNNEL_INPUT, "resize-y")}
            />
          </FunnelField>
          <div className="mt-1 flex justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className="cursor-pointer rounded-[4px] px-4 py-2 font-mono text-[10px] uppercase tracking-[0.15em] text-muted transition-colors hover:text-body"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={pending}
              className="cursor-pointer rounded-[4px] px-4 py-2 font-mono text-[10px] uppercase tracking-[0.15em] text-platinum transition-opacity disabled:opacity-50"
              style={{
                background: "rgba(231,226,216,0.1)",
                border: "1px solid rgba(231,226,216,0.2)",
              }}
            >
              {pending ? "Saving…" : mode === "create" ? "Create" : "Save"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

function FunnelField({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className="tlm">{label}</span>
      {children}
    </label>
  );
}

// ---------------------------------------------------------------------------
// Ledger (the secondary power-filter view)
// ---------------------------------------------------------------------------

type Filters = InterceptsLedgerFilters;

const EMPTY_FILTERS: Filters = {
  status: "active",
  origin: "",
  route: "",
  eligibility: "",
  company: "",
  minScore: "",
};

const LIVE = new Set(["new", "alerted", "digested"]);

function Ledger({
  opportunities,
  feedAdapters,
  filters,
  onFiltersChange,
}: {
  opportunities: Opportunity[];
  feedAdapters: { id: string; label: string }[];
  filters: Filters;
  onFiltersChange: React.Dispatch<React.SetStateAction<Filters>>;
}) {
  const f = filters;
  const set = (k: keyof Filters, v: string) =>
    onFiltersChange((current) => ({ ...current, [k]: v }));

  const rows = useMemo(() => {
    const min = Number(f.minScore);
    return opportunities.filter((o) => {
      if (f.status === "active" && !LIVE.has(o.status)) return false;
      if (f.status !== "active" && f.status !== "all" && o.status !== f.status) return false;
      if (f.origin && o.origin !== f.origin) return false;
      if (f.route && o.route !== f.route) return false;
      if (f.eligibility && o.eligibility !== f.eligibility) return false;
      if (f.company && !o.company.toLowerCase().includes(f.company.toLowerCase())) return false;
      if (f.minScore && !Number.isNaN(min) && (o.score ?? -1) < min) return false;
      return true;
    });
  }, [opportunities, f]);

  return (
    <section className="facet relative overflow-hidden">
      <div className="sheen" />
      <div className="relative px-6 pb-6 pt-5">
        <div className="mb-4 flex items-center gap-3">
          <span className="font-mono text-[9.5px] uppercase tracking-[0.25em] text-mid">
            Ledger
          </span>
          <span className="font-mono text-[8px] uppercase tracking-[0.15em] text-faint">
            {rows.length} of {opportunities.length} · in-memory filter
          </span>
          <span className="h-px flex-1" style={{ background: "var(--pg-rule-h-left)" }} />
        </div>

        <div className="mb-5 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          <Select
            label="Status"
            value={f.status}
            onChange={(v) => set("status", v)}
            options={[
              ["active", "active"],
              ["all", "all"],
              ["new", "new"],
              ["alerted", "alerted"],
              ["digested", "digested"],
              ["applied", "applied"],
              ["dismissed", "dismissed"],
              ["archived", "archived"],
            ]}
          />
          <Select
            label="Origin"
            value={f.origin}
            onChange={(v) => set("origin", v)}
            options={[
              ["", "any"],
              ["board", "boards"],
              ["feed", `feeds${feedAdapters.length ? "" : " (none)"}`],
            ]}
          />
          <Select
            label="Route"
            value={f.route}
            onChange={(v) => set("route", v)}
            options={[
              ["", "any"],
              ["instant", "instant"],
              ["digest", "digest"],
              ["none", "none"],
            ]}
          />
          <Select
            label="Eligibility"
            value={f.eligibility}
            onChange={(v) => set("eligibility", v)}
            options={[
              ["", "any"],
              ["eligible", "eligible"],
              ["soft", "soft"],
              ["exceptional_only", "exceptional only"],
              ["ineligible", "ineligible"],
              ["unknown", "unknown"],
            ]}
          />
          <Field
            label="Company"
            value={f.company}
            onChange={(v) => set("company", v)}
            placeholder="name…"
          />
          <Field
            label="Min score"
            value={f.minScore}
            onChange={(v) => set("minScore", v)}
            placeholder="1–10"
          />
        </div>

        <div className="overflow-x-auto">
          <div className="min-w-[820px]">
            <div
              className="flex items-center gap-3 border-b px-2 pb-2.5"
              style={{ borderColor: "var(--pg-rule-faint)" }}
            >
              <LedgerHead className="w-9 text-center">Fit</LedgerHead>
              <LedgerHead className="flex-1">Target</LedgerHead>
              <LedgerHead className="w-28">Workplace</LedgerHead>
              <LedgerHead className="w-32">Eligibility</LedgerHead>
              <LedgerHead className="w-20">Route</LedgerHead>
              <LedgerHead className="w-24">Status</LedgerHead>
              <LedgerHead className="w-16 text-right">Age</LedgerHead>
            </div>
            {rows.length === 0 ? (
              <p className="px-2 py-8 text-center text-sm text-mid">
                Nothing in view — loosen the filters.
              </p>
            ) : (
              rows.map((o) => <LedgerRow key={o.id} o={o} />)
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

function LedgerRow({ o }: { o: Opportunity }) {
  const bright = (o.score ?? 0) >= 7;
  return (
    <Link
      href={`/jobs/${o.id}`}
      className="flex items-center gap-3 border-b px-2 py-3 transition-colors hover:bg-[rgba(231,226,216,0.025)]"
      style={{ borderColor: "var(--pg-rule-faint)" }}
    >
      <span className="w-9 text-center">
        <Numeral score={o.score} size={22} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate font-serif text-[16px] text-body">{o.title}</span>
        <span className="mt-0.5 block truncate font-mono text-[10px] tracking-[0.02em] text-muted">
          {o.company} · {o.ats}
        </span>
      </span>
      <span className="w-28 font-mono text-[10.5px] text-mid">{o.workplace}</span>
      <span className="w-32 font-mono text-[10.5px] text-mid">
        {o.eligibility.replace(/_/g, " ")}
      </span>
      <span className="w-20 font-mono text-[10px] text-dim">{o.route ?? "—"}</span>
      <span
        className="w-24 font-mono text-[9.5px] uppercase tracking-[0.1em]"
        style={{ color: bright ? "var(--color-platinum-2)" : "var(--color-mid)" }}
      >
        {statusLabel(o)}
      </span>
      <span className="w-16 text-right font-mono text-[10px] text-dim">{o.postedAgo}</span>
    </Link>
  );
}

function LedgerHead({
  className,
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <span
      className={cx("font-mono text-[8px] uppercase tracking-[0.15em] text-faint", className)}
    >
      {children}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Small controls
// ---------------------------------------------------------------------------

function Segmented({
  value,
  onChange,
  options,
  className,
}: {
  value: string;
  onChange: (v: string) => void;
  options: Array<[string, string]>;
  className?: string;
}) {
  return (
    <div
      className={cx("flex gap-0.5 rounded-[4px] p-[3px]", className)}
      style={{
        background: "rgba(231,226,216,0.025)",
        border: "1px solid rgba(231,226,216,0.08)",
      }}
    >
      {options.map(([v, label]) => {
        const on = v === value;
        return (
          <button
            key={v}
            type="button"
            onClick={() => onChange(v)}
            className={cx(
              "cursor-pointer rounded-[2px] px-3.5 py-1.5 font-mono text-[9.5px] uppercase tracking-[0.15em] transition-colors",
              on ? "text-platinum" : "text-muted hover:text-body",
            )}
            style={on ? { background: "rgba(231,226,216,0.1)" } : undefined}
          >
            {label}
          </button>
        );
      })}
    </div>
  );
}

function Select({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: Array<[string, string]>;
}) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className="tlm">{label}</span>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="rounded-[4px] border border-hairline-2 bg-black/40 px-2 py-2 font-mono text-xs text-body outline-none focus:border-[rgba(231,226,216,0.32)]"
      >
        {options.map(([v, text]) => (
          <option key={v} value={v}>
            {text}
          </option>
        ))}
      </select>
    </label>
  );
}

function Field({
  label,
  value,
  onChange,
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
}) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className="tlm">{label}</span>
      <input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="rounded-[4px] border border-hairline-2 bg-black/40 px-2 py-2 font-mono text-xs text-body outline-none placeholder:text-faint focus:border-[rgba(231,226,216,0.32)]"
      />
    </label>
  );
}
