"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { defineFacts, defineReadTool, type RegistryDeclarations } from "@steerable/core";
import { SteerableProvider, usePublishedFacts, useSteerableRuntime, useSurfaceRegistration } from "@steerable/react";
import { factsMeta, readToolMeta, surfaceMeta, validateFactsSnapshot } from "@/steerable/capabilities/meta";

interface SteeringContextValue {
  surfaceId: string | null;
  factsSnapshot: Record<string, unknown> | null;
  setPublishedFacts: (surfaceId: string, factsId: string, snapshot: Record<string, unknown>) => void;
  seedFactsSnapshot: (factsId: string, snapshot: Record<string, unknown>) => void;
  clearPublishedFacts: (surfaceId: string, factsId: string, snapshot?: Record<string, unknown>) => void;
}

const SteeringContext = createContext<SteeringContextValue | null>(null);

function serverOnly(): never {
  throw new Error("server-only");
}

/**
 * Browser-safe declarations: read tools can be discovered but never execute
 * here. The client registry declares no actions (executors are server-only),
 * so surface capability lists must be filtered to the client-declared IDs —
 * exactly as registry.server.ts does — or CapabilityRegistry rejects the
 * first action ID as unknown_surface_capability and the whole dashboard
 * shell crashes (2026-07-11 browser-E2E regression).
 */
export function buildClientDeclarations(
  snapshots: { current: Record<string, Record<string, unknown>> },
  lastKnown: { current: Record<string, Record<string, unknown>> } = snapshots,
): RegistryDeclarations {
  const clientCapabilityIds = new Set([
    ...readToolMeta.map((meta) => meta.id),
    ...factsMeta.map((meta) => meta.id),
  ]);
  return {
    readTools: readToolMeta.map((meta) => defineReadTool({ ...meta, query: serverOnly })),
    facts: factsMeta.map((meta) => defineFacts({
      ...meta,
      publish: () => {
        // React runs ALL cleanups before new effects during route replacement
        // (and StrictMode double-invocation), so the "current" entry can be
        // transiently absent between an old publisher's cleanup and the new
        // publisher's set-effect. Fall back to the last snapshot ever seen —
        // it is replaced moments later by the incoming surface's set-effect,
        // and the steering request itself always carries the CURRENT context
        // state, never this fallback (2026-07-11 browser-E2E round 2).
        const snapshot = snapshots.current[meta.id] ?? lastKnown.current[meta.id];
        if (!snapshot) throw new Error(`No client facts snapshot published for ${meta.id}.`);
        return validateFactsSnapshot(meta, snapshot);
      },
    })),
    surfaces: surfaceMeta.map((surface) => ({
      ...surface,
      capabilities: surface.capabilities.filter((id) => clientCapabilityIds.has(id)),
    })),
  };
}

export function DashboardSteeringProvider({ children }: { children: ReactNode }) {
  const snapshots = useRef<Record<string, Record<string, unknown>>>({});
  const lastKnown = useRef<Record<string, Record<string, unknown>>>({});
  // The refs are captured for LATER reads inside publish(); nothing reads
  // .current during render, so the compiler's ref-in-render rule is a false
  // positive here.
  const declarations = useMemo(
    // eslint-disable-next-line react-hooks/refs
    () => buildClientDeclarations(snapshots, lastKnown),
    [snapshots, lastKnown],
  );
  const runtime = useSteerableRuntime({ declarations });
  const [current, setCurrent] = useState<{ surfaceId: string; factsSnapshot: Record<string, unknown> } | null>(null);
  const setPublishedFacts = useCallback((surfaceId: string, factsId: string, snapshot: Record<string, unknown>) => {
    snapshots.current[factsId] = snapshot;
    lastKnown.current[factsId] = snapshot;
    setCurrent({ surfaceId, factsSnapshot: snapshot });
  }, []);
  // Ref-only write, safe during render: SteeringFacts must seed the snapshot
  // BEFORE usePublishedFacts' effect calls the facts publisher. Seeding in an
  // effect is too late — the publisher effect is registered first.
  const seedFactsSnapshot = useCallback((factsId: string, snapshot: Record<string, unknown>) => {
    snapshots.current[factsId] = snapshot;
    lastKnown.current[factsId] = snapshot;
  }, []);
  // Ownership-aware: an unmounting publisher may only clear the snapshot IT
  // wrote. During route replacement the old instance's cleanup runs AFTER the
  // new instance has seeded the same factsId; unconditional deletion would
  // strand the new publisher against an empty ref. lastKnown is never cleared.
  const clearPublishedFacts = useCallback((surfaceId: string, factsId: string, snapshot?: Record<string, unknown>) => {
    if (snapshot === undefined || snapshots.current[factsId] === snapshot) {
      delete snapshots.current[factsId];
    }
    setCurrent((existing) => existing?.surfaceId === surfaceId ? null : existing);
  }, []);
  const value = useMemo(() => ({ surfaceId: current?.surfaceId ?? null, factsSnapshot: current?.factsSnapshot ?? null, setPublishedFacts, seedFactsSnapshot, clearPublishedFacts }), [clearPublishedFacts, current, seedFactsSnapshot, setPublishedFacts]);
  return <SteerableProvider runtime={runtime}><SteeringContext.Provider value={value}>{children}</SteeringContext.Provider></SteerableProvider>;
}

/** Returns the current live surface and its last published bounded context for the future chat panel. */
export function useSteeringContext(): Pick<SteeringContextValue, "surfaceId" | "factsSnapshot"> {
  const context = useContext(SteeringContext);
  if (!context) throw new Error("useSteeringContext must be used inside DashboardSteeringProvider.");
  return { surfaceId: context.surfaceId, factsSnapshot: context.factsSnapshot };
}

/** Invisible per-route publisher. Server components pass only serialized, bounded values as props. */
export function SteeringFacts({ surfaceId, factsId, snapshot }: { surfaceId: string; factsId: string; snapshot: Record<string, unknown> }) {
  const context = useContext(SteeringContext);
  if (!context) throw new Error("SteeringFacts must be used inside DashboardSteeringProvider.");
  // Seed during render so the publisher effect below never races an empty ref.
  context.seedFactsSnapshot(factsId, snapshot);
  useSurfaceRegistration(surfaceId);
  const { values } = usePublishedFacts(factsId, [snapshot]);
  const published = values ?? snapshot;
  const { setPublishedFacts, clearPublishedFacts } = context;
  useEffect(() => {
    setPublishedFacts(surfaceId, factsId, published);
    return () => clearPublishedFacts(surfaceId, factsId, published);
  }, [clearPublishedFacts, factsId, published, setPublishedFacts, surfaceId]);
  return null;
}
