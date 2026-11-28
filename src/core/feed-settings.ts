import { isRemoteRocketshipPage, REMOTEROCKETSHIP_PAGE_RULE } from "@/adapters/remoterocketship-pages";
import { termToPattern } from "./targeting";

/**
 * The feed fields the /ops editor exposes, as submitted form strings. Lists
 * of plain terms accept commas or newlines; pattern lists are one regex per
 * line, since a regular expression may itself contain a comma.
 */
export interface EditableFeedQueryInput {
  titles: string;
  titlePatterns?: string;
  titleExclude?: string;
  titleExcludePatterns?: string;
  industryIds?: string;
  creditBudget?: string;
  onsiteBackfill?: string;
  pages?: string;
  /** "true": targeting follows the filter policy; "false": hand-edited. */
  managed?: string;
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

function splitLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((value) => value.trim())
    .filter(Boolean);
}

function sameList(a: unknown, b: readonly unknown[]): boolean {
  const left = Array.isArray(a) ? a : [];
  return left.length === b.length && left.every((value, index) => value === b[index]);
}

function validPatterns(patterns: string[], field: string): string[] {
  for (const source of patterns) {
    try {
      new RegExp(source, "i");
    } catch {
      throw new FeedSettingsInputError(`${field}: "${source}" is not a valid regular expression`);
    }
  }
  return patterns;
}

/** Fields whose hand edit makes a managed row hand-edited. */
const TARGETING_FIELDS = ["titles", "titlePatterns", "titleExclude", "titleExcludePatterns", "industryIds", "pages"];

/**
 * Merge the fields exposed by /ops without retaining values the user cleared.
 *
 * Title patterns replace title keywords in a TheirStack request, so a title
 * edit alone would otherwise be ignored on a row that has patterns. When the
 * titles change and the patterns are left as they were, the patterns are
 * regenerated from the new titles; patterns the user edited are kept as typed.
 *
 * A managed row (targeting derived from the filter policy) becomes hand-edited
 * as soon as any targeting field is changed here, since a later policy sync
 * would otherwise overwrite the edit. Choosing "managed" again with no
 * targeting edits hands the row back to the policy (the caller regenerates it).
 */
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
  const titlesChanged = !sameList(current.titles, next.titles as string[]);

  if (input.titlePatterns !== undefined) {
    const patterns = validPatterns(splitLines(input.titlePatterns), "title patterns");
    const patternsChanged = !sameList(current.titlePatterns, patterns);
    if (patternsChanged) next.titlePatterns = patterns;
    else if (titlesChanged && patterns.length > 0) {
      next.titlePatterns = (next.titles as string[]).map(termToPattern);
    }
  } else if (titlesChanged && Array.isArray(current.titlePatterns) && current.titlePatterns.length > 0) {
    next.titlePatterns = (next.titles as string[]).map(termToPattern);
  }

  if (input.titleExclude !== undefined) {
    next.titleExclude = splitList(input.titleExclude);
  }

  if (input.titleExcludePatterns !== undefined) {
    next.titleExcludePatterns = validPatterns(splitLines(input.titleExcludePatterns), "exclude patterns");
  }

  if (input.pages !== undefined) {
    const pages = splitLines(input.pages);
    const bad = pages.find((page) => !isRemoteRocketshipPage(page));
    if (bad !== undefined) {
      throw new FeedSettingsInputError(`page "${bad.slice(0, 80)}" is not allowed: use ${REMOTEROCKETSHIP_PAGE_RULE}`);
    }
    next.pages = pages;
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

  if (input.managed !== undefined && !new Set(["true", "false"]).has(input.managed)) {
    throw new FeedSettingsInputError("targeting must be managed or hand-edited");
  }
  const targetingEdited = TARGETING_FIELDS.some(
    (field) => JSON.stringify(next[field] ?? []) !== JSON.stringify(current[field] ?? []),
  );
  const wantsManaged = input.managed === undefined ? current.managed === true : input.managed === "true";
  next.managed = wantsManaged && !targetingEdited;

  return next;
}
