"use client";

import { useEffect, useEffectEvent, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Button, cx } from "@/components/ui";
import { useSteeringContext } from "@/steerable/client";
import { OPEN_STEERING_EVENT } from "./OpenSteeringButton";
import {
  partitionActivityInvocations,
  summarizeActivityInvocation,
  type ActivityInvocation,
  type ActivityStep,
  type HeldState,
} from "./activity";
import { resolveContinuationSurface } from "./continuation";
import type { SteeringStepStatus, SteeringStreamEvent } from "@/steerable/runtime/events";

interface ChatMessage {
  role: "user" | "assistant";
  content: string;
  kind?: "answer" | "clarification" | "refusal" | "note";
}

interface PendingContinuation {
  invocationId: string;
  sourceSurfaceId: string;
  targetSurfaceId: string;
  timeoutMs: number;
  serverHeld: boolean;
}

export function SteeringPanel() {
  const router = useRouter();
  const { surfaceId, factsSnapshot } = useSteeringContext();
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [invocations, setInvocations] = useState<ActivityInvocation[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [grant, setGrant] = useState<Record<string, boolean>>({});
  const [showOlderActivity, setShowOlderActivity] = useState(false);
  const [expandedActivityId, setExpandedActivityId] = useState<string | null>(null);
  const [continuationVersion, setContinuationVersion] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pendingContinuationRef = useRef<PendingContinuation | null>(null);
  const continuationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const continuationRequestRef = useRef(false);

  useEffect(() => {
    const openPanel = () => setOpen(true);
    window.addEventListener(OPEN_STEERING_EVENT, openPanel);
    return () => window.removeEventListener(OPEN_STEERING_EVENT, openPanel);
  }, []);

  const onSurfaceRegistration = useEffectEvent((registeredSurfaceId: string | null) => {
    const pending = pendingContinuationRef.current;
    if (!pending || continuationRequestRef.current) return;
    const transition = resolveContinuationSurface(pending, registeredSurfaceId);
    if (transition === "resume") {
      clearContinuationWait();
      void postContinuation(pending.invocationId, {
        surfaceRegistered: registeredSurfaceId!,
      });
      return;
    }
    if (transition === "cancel") {
      clearContinuationWait();
      void postContinuation(pending.invocationId, {
        surfaceCanceled: true,
        surfaceRegistered: registeredSurfaceId!,
      });
    }
  });

  useEffect(() => {
    onSurfaceRegistration(surfaceId);
  }, [surfaceId, continuationVersion]);

  async function send(event?: FormEvent) {
    event?.preventDefault();
    const content = input.trim();
    if (!content || busy || !surfaceId || !factsSnapshot) return;
    const history = messages.map(({ role, content: priorContent }) => ({
      role,
      content: priorContent,
    }));
    setMessages((current) => [...current, { role: "user", content }]);
    setInput("");
    setBusy(true);
    setError(null);
    scrollDown();
    try {
      await consumeStream("/api/steer", {
        message: content,
        history,
        surfaceId,
        facts: factsSnapshot,
      });
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
      scrollDown();
    }
  }

  async function decide(invocationId: string, decision: "approve" | "decline") {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const succeeded = await consumeStream("/api/steer/resume", {
        invocationId,
        decision,
        grant: decision === "approve" && grant[invocationId] === true,
      });
      if (succeeded) {
        setInvocations((current) =>
          current.map((invocation) =>
            invocation.invocationId === invocationId
              ? { ...invocation, held: undefined }
              : invocation,
          ),
        );
      }
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  async function retryContinuation(invocationId: string) {
    if (busy || continuationRequestRef.current) return;
    await postContinuation(invocationId, {
      retry: true,
      ...(surfaceId ? { surfaceRegistered: surfaceId } : {}),
    });
  }

  async function postContinuation(invocationId: string, body: Record<string, unknown>) {
    if (continuationRequestRef.current) return;
    continuationRequestRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await consumeStream("/api/steer/resume", { invocationId, ...body });
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      continuationRequestRef.current = false;
      setBusy(false);
      scrollDown();
    }
  }

  function armContinuationWait(event: {
    invocationId: string;
    surface: string;
    timeoutMs?: number;
  }) {
    clearContinuationWait();
    const timeoutMs = event.timeoutMs ?? 5000;
    const pending: PendingContinuation = {
      invocationId: event.invocationId,
      sourceSurfaceId: surfaceId ?? "",
      targetSurfaceId: event.surface,
      timeoutMs,
      serverHeld: false,
    };
    pendingContinuationRef.current = pending;
    // The server is stateless per request, so the mounted panel owns the exact
    // 5s navigation wait. If this callback never arrives, the server also
    // expires the persisted heldAt boundary (plus grace) on its next touch.
    continuationTimerRef.current = setTimeout(() => {
      if (pendingContinuationRef.current !== pending) return;
      clearContinuationWait();
      void postContinuation(pending.invocationId, { surfaceTimeout: true });
    }, timeoutMs);
  }

  function clearContinuationWait() {
    if (continuationTimerRef.current) clearTimeout(continuationTimerRef.current);
    continuationTimerRef.current = null;
    pendingContinuationRef.current = null;
  }

  async function undo(invocationId: string, stepId?: string) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/steer/undo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ invocationId, ...(stepId ? { stepId } : {}) }),
      });
      const result = (await response.json()) as {
        error?: string;
        perHandleResults?: Array<{ stepId: string; status: string; errorSummary?: string }>;
      };
      if (!response.ok) throw new Error(result.error ?? `Undo failed (${response.status}).`);
      setInvocations((current) =>
        current.map((invocation) => {
          if (invocation.invocationId !== invocationId) return invocation;
          return {
            ...invocation,
            steps: invocation.steps.map((step) => {
              const outcome = result.perHandleResults?.find(
                (candidate) => candidate.stepId === step.stepId,
              );
              return outcome?.status === "succeeded"
                ? { ...step, status: "undone" as const, undoAvailable: false }
                : outcome?.errorSummary
                  ? { ...step, error: outcome.errorSummary }
                  : step;
            }),
          };
        }),
      );
      router.refresh();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  async function consumeStream(url: string, body: unknown): Promise<boolean> {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok || !response.body) {
      const data = (await response.json().catch(() => ({}))) as { error?: string };
      throw new Error(data.error ?? `Steer request failed (${response.status}).`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let terminal = false;
    let failed = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line) {
            const event = JSON.parse(line) as SteeringStreamEvent;
            failed ||= event.type === "error";
            terminal ||= handleEvent(event);
          }
          newline = buffer.indexOf("\n");
        }
      }
      const tail = buffer.trim();
      if (tail) {
        const event = JSON.parse(tail) as SteeringStreamEvent;
        failed ||= event.type === "error";
        terminal ||= handleEvent(event);
      }
      if (!terminal) {
        failed = true;
        setError(
          "The response ended early. Any completed actions are kept in the activity log below.",
        );
      }
    } catch (cause) {
      failed = true;
      setError(errorMessage(cause));
    }
    return !failed;
  }

  function handleEvent(event: SteeringStreamEvent): boolean {
    switch (event.type) {
      case "message":
        setMessages((current) => [
          ...current,
          { role: "assistant", content: event.text, kind: event.kind },
        ]);
        break;
      case "step":
        updateInvocation(event.invocationId, (invocation) => {
          const existing = invocation.steps.find((step) => step.stepId === event.stepId);
          const next: ActivityStep = {
            stepId: event.stepId,
            actionId: event.actionId,
            title: event.title,
            status: event.status,
            error: event.error,
            undoAvailable: existing?.undoAvailable ?? false,
          };
          return {
            ...invocation,
            steps: existing
              ? invocation.steps.map((step) => (step.stepId === event.stepId ? next : step))
              : [...invocation.steps, next],
          };
        });
        break;
      case "undo_available":
        updateInvocation(event.invocationId, (invocation) => ({
          ...invocation,
          steps: invocation.steps.map((step) =>
            step.stepId === event.stepId ? { ...step, undoAvailable: true } : step,
          ),
        }));
        break;
      case "held":
        updateInvocation(event.invocationId, (invocation) => ({
          ...invocation,
          held: {
            boundary: event.boundary,
            gate: event.gate,
            planSteps: event.planSteps,
            planPreview: event.planPreview,
            grantEligible: event.grantEligible,
          },
        }));
        break;
      case "navigation":
        if (event.continuation) armContinuationWait(event);
        router.push(event.path);
        break;
      case "cross_surface":
        if (event.status === "waiting") {
          const pending = pendingContinuationRef.current;
          if (
            pending?.invocationId === event.invocationId &&
            pending.targetSurfaceId === event.targetSurfaceId
          ) {
            pending.serverHeld = true;
            setContinuationVersion((version) => version + 1);
          }
        }
        if (event.status !== "waiting") clearContinuationWait();
        updateInvocation(event.invocationId, (invocation) => ({
          ...invocation,
          crossSurface: {
            status: event.status,
            targetSurfaceId: event.targetSurfaceId,
            message: event.message,
            retryable: event.retryable === true,
          },
        }));
        break;
      case "done":
        if (event.mutated) router.refresh();
        if (event.invocationId) {
          updateInvocation(event.invocationId, (invocation) =>
            invocation.crossSurface?.status === "continuing"
              ? { ...invocation, crossSurface: undefined }
              : invocation,
          );
        }
        return true;
      case "error":
        setError(event.message);
        return true;
      default:
        break;
    }
    scrollDown();
    return false;
  }

  function updateInvocation(
    invocationId: string,
    update: (invocation: ActivityInvocation) => ActivityInvocation,
  ) {
    setInvocations((current) => {
      const existing = current.find((invocation) => invocation.invocationId === invocationId);
      if (!existing) return [...current, update({ invocationId, steps: [] })];
      return current.map((invocation) =>
        invocation.invocationId === invocationId ? update(invocation) : invocation,
      );
    });
  }

  function scrollDown() {
    setTimeout(
      () =>
        scrollRef.current?.scrollTo({
          top: scrollRef.current.scrollHeight,
          behavior: "smooth",
        }),
      30,
    );
  }

  const { attention, visibleArchived, olderCount } = partitionActivityInvocations(invocations, {
    showOlder: showOlderActivity,
  });

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        aria-controls="steering-panel"
        className={cx(
          // The primary steer control: one refined bone-toned pill, the single
          // bright object on the stealth field. Held a step deeper than the
          // sacred signal bone so it reads as a machined instrument, not a
          // glowing lozenge — soft dark elevation and a faint top light in
          // place of a bone halo. A trailing spacer mirrors the status dot so
          // the label sits optically centered despite the wide mono tracking.
          "fixed bottom-6 right-6 z-40 flex cursor-pointer items-center justify-center gap-2.5 rounded-[6px] px-6 py-3.5 font-mono text-[12px] font-semibold uppercase tracking-[0.22em] [text-indent:0.22em] transition-all",
          "bg-[#d8d3c8] text-[#111311] [border:1px_solid_rgba(231,226,216,.14)] [box-shadow:0_2px_10px_rgba(0,0,0,.45),inset_0_1px_0_rgba(255,255,255,.14)] hover:bg-[#e2ddd2]",
          open && "right-[min(436px,calc(100vw-1rem))]",
        )}
      >
        <span
          className={cx(
            "size-2 rounded-full",
            busy ? "pulse bg-[#111311]" : "border border-[#11131155]",
          )}
        />
        Steer
        <span aria-hidden className="size-2" />
      </button>

      <aside
        id="steering-panel"
        aria-hidden={!open}
        inert={!open}
        className={cx(
          "fixed inset-y-0 right-0 z-50 flex w-[min(420px,calc(100vw-1rem))] flex-col overflow-hidden transition-transform duration-300",
          // --pg-panel is a GRADIENT: it must be set via the `background`
          // shorthand, not `background-color` — the plain bg- arbitrary-value
          // utility compiles to the latter, which is invalid for gradients and
          // left the panel fully transparent (2026-07-11 user report). Solid
          // fallback first for safety. NB: never write a class-shaped token in
          // comments — Tailwind's scanner picks it up as a real utility.
          "bg-[#141618] [background:var(--pg-panel)] [box-shadow:var(--pg-panel-shadow)] [border-left:1px_solid_rgba(231,226,216,.1)]",
          open ? "translate-x-0" : "translate-x-full",
        )}
      >
        <div className="sheen" />
        <header className="relative flex h-[60px] shrink-0 items-center justify-between px-5">
          <div>
            <p className="font-serif text-[20px] font-medium text-platinum">Steer</p>
            <p className="font-mono text-[8px] uppercase tracking-[0.2em] text-faint">
              {surfaceId ? `${surfaceId} · live` : "standby"}
            </p>
          </div>
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="font-mono text-[9px] uppercase tracking-[0.18em] text-dim hover:text-mid"
          >
            Close
          </button>
          <span
            className="pointer-events-none absolute inset-x-5 bottom-0 h-px"
            style={{ background: "var(--pg-rule-h)" }}
          />
        </header>

        <div ref={scrollRef} className="flex-1 overflow-y-auto px-4 py-5">
          {messages.length === 0 && invocations.length === 0 && (
            <div className="flex min-h-[280px] flex-col items-center justify-center px-7 text-center">
              <p className="max-w-[19rem] font-serif text-[22px] leading-snug text-platinum">
                Control the app through text.
              </p>
              <p className="mt-3 max-w-[19rem] text-[13px] leading-relaxed text-muted">
                Explain what you need done, Peregrine does it. Add to the watchlist, clear
                stale jobs, configure settings — all through text.
              </p>
              <p className="mt-5 font-mono text-[8px] uppercase tracking-[0.18em] text-faint">
                every action logs here · undo stays close
              </p>
            </div>
          )}

          <div className="flex flex-col gap-4">
            {messages.map((message, index) => (
              <div
                key={`${message.role}-${index}`}
                className={cx("flex flex-col gap-1", message.role === "user" && "items-end")}
              >
                <span className="font-mono text-[8px] uppercase tracking-[0.18em] text-faint">
                  {message.role === "user" ? "you" : (message.kind ?? "peregrine")}
                </span>
                <p
                  className={cx(
                    "max-w-[90%] whitespace-pre-wrap rounded-[6px] px-3 py-2 text-xs leading-relaxed",
                    message.role === "user"
                      ? "bg-[rgba(231,226,216,.07)] text-body [border:1px_solid_rgba(231,226,216,.13)]"
                      : message.kind === "refusal"
                        ? "text-bone [border:1px_solid_rgba(231,226,216,.24)]"
                        : "bg-[rgba(231,226,216,.035)] text-mid",
                  )}
                >
                  {message.content}
                </p>
              </div>
            ))}

            {attention.map((invocation) => (
              <ActivityTrail
                key={invocation.invocationId}
                invocation={invocation}
                busy={busy}
                grant={grant[invocation.invocationId] === true}
                onGrant={(checked) =>
                  setGrant((current) => ({ ...current, [invocation.invocationId]: checked }))
                }
                onDecision={(decision) => void decide(invocation.invocationId, decision)}
                onUndo={(stepId) => void undo(invocation.invocationId, stepId)}
                onRetry={() => void retryContinuation(invocation.invocationId)}
              />
            ))}

            {visibleArchived.length > 0 && (
              <section className="overflow-hidden rounded-[8px] bg-[rgba(231,226,216,.018)] [border:1px_solid_rgba(231,226,216,.08)]">
                <div className="flex items-center justify-between px-3 py-2.5">
                  <span className="font-mono text-[8px] uppercase tracking-[0.2em] text-faint">
                    Activity · {invocations.length - attention.length}
                  </span>
                  {olderCount > 0 && (
                    <button
                      type="button"
                      onClick={() => setShowOlderActivity((current) => !current)}
                      className="font-mono text-[8px] uppercase tracking-[0.15em] text-muted hover:text-body"
                    >
                      {showOlderActivity ? "show recent" : `show older (${olderCount})`}
                    </button>
                  )}
                </div>
                <div className="[border-top:1px_solid_rgba(231,226,216,.07)]">
                  {visibleArchived.map((invocation) => {
                    const expanded = expandedActivityId === invocation.invocationId;
                    const summary = summarizeActivityInvocation(invocation);
                    const undoCount = invocation.steps.filter(
                      (step) => step.undoAvailable,
                    ).length;
                    return (
                      <div
                        key={invocation.invocationId}
                        className="[border-top:1px_solid_rgba(231,226,216,.045)] first:border-t-0"
                      >
                        <div className="flex min-h-9 items-center gap-2 px-3">
                          <button
                            type="button"
                            aria-expanded={expanded}
                            onClick={() =>
                              setExpandedActivityId((current) =>
                                current === invocation.invocationId
                                  ? null
                                  : invocation.invocationId,
                              )
                            }
                            className="flex min-w-0 flex-1 items-center gap-2 text-left"
                          >
                            <span
                              className="font-mono text-[8px] text-faint"
                              aria-hidden="true"
                            >
                              {expanded ? "−" : "+"}
                            </span>
                            <span className="min-w-0 flex-1 truncate text-[11px] text-mid">
                              {summary.title}
                            </span>
                            <span
                              className={cx(
                                "shrink-0 font-mono text-[7px] uppercase tracking-[0.14em]",
                                summary.status === "failed" || summary.status === "declined"
                                  ? "text-bone"
                                  : "text-faint",
                              )}
                            >
                              {summary.status}
                            </span>
                          </button>
                          {undoCount > 0 && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void undo(invocation.invocationId)}
                              className="shrink-0 font-mono text-[7px] uppercase tracking-[0.14em] text-muted hover:text-body disabled:opacity-40"
                            >
                              {undoCount > 1 ? "Undo all" : "Undo"}
                            </button>
                          )}
                        </div>
                        {expanded && (
                          <div className="px-2 pb-2">
                            <ActivityTrail
                              invocation={invocation}
                              busy={busy}
                              grant={grant[invocation.invocationId] === true}
                              onGrant={(checked) =>
                                setGrant((current) => ({
                                  ...current,
                                  [invocation.invocationId]: checked,
                                }))
                              }
                              onDecision={(decision) =>
                                void decide(invocation.invocationId, decision)
                              }
                              onUndo={(stepId) => void undo(invocation.invocationId, stepId)}
                              onRetry={() => void retryContinuation(invocation.invocationId)}
                            />
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {busy && (
              <div className="flex items-center gap-2 px-1 font-mono text-[9px] uppercase tracking-[0.18em] text-dim">
                <span className="pulse size-1.5 rounded-full bg-body" /> resolving
              </div>
            )}
            {error && (
              <div className="rounded-[6px] px-3 py-2 text-xs leading-relaxed text-bone [border:1px_solid_rgba(231,226,216,.28)]">
                <p className="font-mono text-[8px] uppercase tracking-[0.2em] text-body">
                  Execution stopped
                </p>
                <p className="mt-1">{error}</p>
              </div>
            )}
          </div>
        </div>

        <form onSubmit={(event) => void send(event)} className="relative shrink-0 p-4">
          <span
            className="pointer-events-none absolute inset-x-4 top-0 h-px"
            style={{ background: "var(--pg-rule-h)" }}
          />
          <textarea
            value={input}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                void send();
              }
            }}
            rows={3}
            aria-label="Steering instruction"
            placeholder={
              surfaceId ? "Ask about this view or give an instruction…" : "Waiting for a live view…"
            }
            disabled={!surfaceId || !factsSnapshot || busy}
            className="w-full resize-none rounded-[4px] border border-hairline-2 bg-black/35 p-3 text-xs leading-relaxed text-body outline-none placeholder:text-faint focus:border-[rgba(231,226,216,.3)] disabled:opacity-50"
          />
          <div className="mt-2 flex items-center justify-between">
            <span className="font-mono text-[8px] uppercase tracking-[0.15em] text-faint">
              ⌘↵ send
            </span>
            <Button
              type="submit"
              variant="ghost"
              disabled={busy || !input.trim() || !surfaceId || !factsSnapshot}
            >
              Send
            </Button>
          </div>
        </form>
      </aside>
    </>
  );
}

function ActivityTrail({
  invocation,
  busy,
  grant,
  onGrant,
  onDecision,
  onUndo,
  onRetry,
}: {
  invocation: ActivityInvocation;
  busy: boolean;
  grant: boolean;
  onGrant: (checked: boolean) => void;
  onDecision: (decision: "approve" | "decline") => void;
  onUndo: (stepId?: string) => void;
  onRetry: () => void;
}) {
  const available = invocation.steps.some((step) => step.undoAvailable);
  return (
    <section className="relative rounded-[8px] bg-[rgba(231,226,216,.028)] px-3 py-3">
      <div className="flex items-center justify-between gap-3">
        <span className="font-mono text-[8px] uppercase tracking-[0.18em] text-faint">
          Activity · {invocation.invocationId.slice(-8)}
        </span>
        {available && (
          <button
            type="button"
            disabled={busy}
            onClick={() => onUndo()}
            className="font-mono text-[8px] uppercase tracking-[0.16em] text-muted hover:text-body disabled:opacity-40"
          >
            Undo all
          </button>
        )}
      </div>
      <div className="mt-2 flex flex-col">
        {invocation.steps.map((step) => (
          <div
            key={step.stepId}
            className="flex items-start gap-2 py-2 [border-top:1px_solid_rgba(231,226,216,.055)]"
          >
            <StatusMark status={step.status} />
            <div className="min-w-0 flex-1">
              <p
                className={cx(
                  "truncate text-xs",
                  ["failed", "held", "declined"].includes(step.status)
                    ? "text-body"
                    : "text-mid",
                )}
              >
                {step.title}
              </p>
              <p className="font-mono text-[8px] uppercase tracking-[0.15em] text-faint">
                {step.status}
              </p>
              {step.error && (
                <p className="mt-1 text-[10px] leading-relaxed text-bone">{step.error}</p>
              )}
            </div>
            {step.undoAvailable && (
              <button
                type="button"
                disabled={busy}
                onClick={() => onUndo(step.stepId)}
                className="font-mono text-[8px] uppercase tracking-[0.15em] text-muted hover:text-body disabled:opacity-40"
              >
                Undo
              </button>
            )}
          </div>
        ))}
      </div>
      {invocation.held && (
        <ApprovalCard
          held={invocation.held}
          busy={busy}
          grant={grant}
          onGrant={onGrant}
          onDecision={onDecision}
        />
      )}
      {invocation.crossSurface && (
        <CrossSurfaceCard state={invocation.crossSurface} busy={busy} onRetry={onRetry} />
      )}
    </section>
  );
}

function CrossSurfaceCard({
  state,
  busy,
  onRetry,
}: {
  state: NonNullable<ActivityInvocation["crossSurface"]>;
  busy: boolean;
  onRetry: () => void;
}) {
  const waiting = state.status === "waiting" || state.status === "continuing";
  return (
    <div className="mt-3 rounded-[6px] bg-[rgba(231,226,216,.045)] p-3 [border:1px_solid_rgba(231,226,216,.14)]">
      <div className="flex items-center gap-2">
        <span
          className={cx(
            "size-1.5 rounded-full",
            waiting ? "pulse bg-body signal-glow" : "border border-mid",
          )}
        />
        <p className="font-mono text-[8px] uppercase tracking-[0.2em] text-body">
          {state.status === "waiting"
            ? "Switching view"
            : state.status === "continuing"
              ? "View ready"
              : "Handoff stopped"}
        </p>
      </div>
      <p className="mt-2 text-[11px] leading-relaxed text-muted">{state.message}</p>
      <p className="mt-2 font-mono text-[8px] uppercase tracking-[0.15em] text-faint">
        target · {state.targetSurfaceId}
      </p>
      {state.retryable && (
        <div className="mt-3 flex justify-end">
          <Button variant="ghost" disabled={busy} onClick={onRetry}>
            Retry
          </Button>
        </div>
      )}
    </div>
  );
}

function ApprovalCard({
  held,
  busy,
  grant,
  onGrant,
  onDecision,
}: {
  held: HeldState;
  busy: boolean;
  grant: boolean;
  onGrant: (checked: boolean) => void;
  onDecision: (decision: "approve" | "decline") => void;
}) {
  return (
    <div className="mt-3 rounded-[6px] bg-[rgba(231,226,216,.055)] p-3 [border:1px_solid_rgba(231,226,216,.16)]">
      <p className="font-mono text-[8px] uppercase tracking-[0.2em] text-body">
        {held.planPreview ? "Planned steps" : "Approval needed"}
      </p>
      <h3 className="mt-1 font-serif text-lg text-platinum">{held.gate.title}</h3>
      <p className="mt-1 text-[11px] leading-relaxed text-muted">{held.gate.description}</p>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {held.gate.effects.map((effect) => (
          <span
            key={effect.actionId}
            className="rounded-[3px] bg-[rgba(231,226,216,.045)] px-1.5 py-1 font-mono text-[7px] uppercase tracking-[0.12em] text-faint"
          >
            {effect.risk} · {effect.reversibility}
            {effect.effects.cost !== "none" ? ` · ${effect.effects.cost}` : ""}
            {effect.effects.external ? " · external" : ""}
          </span>
        ))}
      </div>
      {held.planPreview && (
        <ol className="mt-3 flex flex-col gap-1.5">
          {held.planSteps.map((step, index) => (
            <li key={step.stepId} className="flex gap-2 text-[11px] text-mid">
              <span className="font-mono text-[8px] text-faint">
                {String(index + 1).padStart(2, "0")}
              </span>
              <span>{step.title}</span>
            </li>
          ))}
        </ol>
      )}
      <p className="mt-3 font-mono text-[8px] leading-relaxed text-faint">
        {held.gate.undoImplications}
      </p>
      {held.grantEligible && (
        <label className="mt-3 flex cursor-pointer items-start gap-2 text-[10px] leading-relaxed text-muted">
          <input
            type="checkbox"
            checked={grant}
            onChange={(event) => onGrant(event.target.checked)}
            className="mt-0.5 accent-[#c7c1b5]"
          />
          Allow this action for this session
        </label>
      )}
      <div className="mt-3 flex justify-end gap-2">
        <Button variant="ghost" disabled={busy} onClick={() => onDecision("decline")}>
          Decline
        </Button>
        <Button variant="primary" disabled={busy} onClick={() => onDecision("approve")}>
          Apply
        </Button>
      </div>
    </div>
  );
}

function StatusMark({ status }: { status: SteeringStepStatus }) {
  return (
    <span
      className={cx(
        "mt-1.5 size-1.5 shrink-0 rounded-full",
        status === "executing" && "pulse bg-body signal-glow",
        ["failed", "held"].includes(status) && "bg-bone signal-glow",
        status === "succeeded" && "bg-mid",
        status === "undone" && "border border-mid bg-transparent",
        ["pending", "declined"].includes(status) && "border border-dim bg-transparent",
      )}
    />
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
