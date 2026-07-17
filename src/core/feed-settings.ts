export interface EditableFeedQueryInput {
  titles: string;
  titleExclude?: string;
  industryIds?: string;
  creditBudget?: string;
  onsiteBackfill?: string;
}

export class FeedSettingsInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FeedSettingsInputError";
  }
}

function splitList(raw: string): string[] {
  return raw
    .split(/[\n,]/)
    .map((value) => value.trim())
    .filter(Boolean);
}

/** Merge the fields exposed by /ops without retaining values the user cleared. */
export function mergeEditableFeedQuery(
  current: Record<string, unknown>,
  input: EditableFeedQueryInput,
): Record<string, unknown> {
  const next: Record<string, unknown> = {
    ...current,
    // The field is always submitted. An empty value intentionally clears the
    // prior title list instead of silently preserving stale configuration.
    titles: splitList(input.titles),
  };

  if (input.titleExclude !== undefined) {
    next.titleExclude = splitList(input.titleExclude);
  }

  if (input.industryIds !== undefined) {
    const rawIds = splitList(input.industryIds);
    const ids = rawIds.map(Number);
    if (ids.some((value) => !Number.isInteger(value) || value < 1)) {
      throw new FeedSettingsInputError("industry ids must be positive integers");
    }
    next.industryIds = ids;
  }

  if (input.creditBudget !== undefined) {
    const rawBudget = input.creditBudget.trim();
    if (rawBudget) {
      const budget = Number(rawBudget);
      if (!Number.isInteger(budget) || budget < 1) {
        throw new FeedSettingsInputError("credit budget must be a positive integer");
      }
      next.creditBudget = budget;
    }
  }

  if (input.onsiteBackfill !== undefined) {
    if (!new Set(["true", "false"]).has(input.onsiteBackfill)) {
      throw new FeedSettingsInputError("onsite backfill must be on or off");
    }
    next.onsiteBackfill = input.onsiteBackfill === "true";
  }

  return next;
}
