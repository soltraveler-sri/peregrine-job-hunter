import type { AtsType, BoardAdapter } from "./types";

/**
 * Adapter registry (docs/history/DESIGN.md §5). Adding an ATS = one new adapter file +
 * one `register` call here. Nothing else in the system changes.
 *
 * PR-1 ships the registry empty; PR-2 registers greenhouse/lever/ashby.
 */

const registry = new Map<AtsType, BoardAdapter>();

export function registerAdapter(adapter: BoardAdapter): void {
  if (registry.has(adapter.id)) {
    throw new Error(`Adapter already registered: ${adapter.id}`);
  }
  registry.set(adapter.id, adapter);
}

export function getAdapter(atsType: string): BoardAdapter | null {
  return registry.get(atsType as AtsType) ?? null;
}

export function listAdapters(): BoardAdapter[] {
  return [...registry.values()];
}

/** Test-only: reset between unit tests. */
export function clearAdapters(): void {
  registry.clear();
}
