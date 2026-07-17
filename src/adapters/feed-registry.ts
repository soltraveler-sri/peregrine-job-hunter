import type { FeedAdapter } from "./types";

/**
 * Feed-adapter registry (DESIGN-V2 §5.1) — the Layer-2 parallel to the board
 * registry. Adding a feed provider = one new adapter file + one `register`
 * call in ./index. The orchestrator (core/feeds.ts) looks adapters up by the
 * `kind` stored on each feed_sources row.
 */

const registry = new Map<string, FeedAdapter>();

export function registerFeedAdapter(adapter: FeedAdapter): void {
  if (registry.has(adapter.id)) {
    throw new Error(`Feed adapter already registered: ${adapter.id}`);
  }
  registry.set(adapter.id, adapter);
}

export function getFeedAdapter(id: string): FeedAdapter | null {
  return registry.get(id) ?? null;
}

export function listFeedAdapters(): FeedAdapter[] {
  return [...registry.values()];
}

/** Test-only: reset between unit tests / register a synthetic adapter. */
export function clearFeedAdapters(): void {
  registry.clear();
}
