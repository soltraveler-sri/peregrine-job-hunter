/**
 * Keep the score-bounded discovery payload while making funnel membership
 * permanent. Window rows win on duplicates because they are already ordered
 * by the highest enrichment score; tracked-only rows are appended afterward.
 */
export function mergeOpportunityRows<T extends { id: string }>(
  windowRows: readonly T[],
  trackedRows: readonly T[],
): T[] {
  const seen = new Set<string>();

  return [...windowRows, ...trackedRows].filter((row) => !seen.has(row.id) && seen.add(row.id));
}
