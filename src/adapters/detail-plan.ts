import type { FetchHints } from "./types";

/**
 * Descriptions fetched per board per poll, for the adapters whose list
 * payload carries no body (Workday, SmartRecruiters). Only postings whose
 * title could pass the filter are fetched (fetching in list order regardless
 * of title would leave relevant postings found by later search terms with no
 * body), stored rows missing a body first (oldest first), then new ones; the
 * rest carry over to the next poll.
 */
export const DETAIL_CAP = 25;

/**
 * Which postings get a description this poll, as indexes into the list, in
 * fetch order. Only titles that could pass the filter; never one already
 * stored with a body; stored rows without a body first, oldest first, then
 * new postings in list order; at most DETAIL_CAP. Without hints (a first
 * poll, a test) every posting is eligible in list order.
 */
export function planDetailFetches(
  postings: Array<{ title: string; applyUrl: string }>,
  hints: FetchHints | undefined,
  cap = DETAIL_CAP,
): number[] {
  const wanted = postings
    .map((p, index) => ({ ...p, index, stored: hints?.stored?.get(p.applyUrl) }))
    .filter((p) => (hints?.wantsDetail ? hints.wantsDetail(p.title) : true))
    .filter((p) => !p.stored?.hasDescription);
  const carried = wanted.filter((p) => p.stored).sort((a, b) => a.stored!.firstSeenAt - b.stored!.firstSeenAt);
  const fresh = wanted.filter((p) => !p.stored);
  return [...carried, ...fresh].slice(0, cap).map((p) => p.index);
}

