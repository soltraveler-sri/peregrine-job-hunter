import type { z } from "zod";

/**
 * Shared parsing for the JSON configuration files a user (or their coding
 * agent) edits under `operator/local/`. Every file is validated through its
 * zod schema, and a failure is reported as one readable error listing the
 * offending paths, so the agent editing the file can fix it without guessing.
 */

export class ConfigFileError extends Error {
  constructor(
    readonly label: string,
    readonly issues: string[],
  ) {
    super(`${label} is invalid:\n${issues.map((issue) => `  - ${issue}`).join("\n")}`);
    this.name = "ConfigFileError";
  }
}

/** "tracks.0.priority: Too big: expected number to be <=9" for each issue. */
export function formatZodIssues(error: z.ZodError, limit = 12): string[] {
  return error.issues.slice(0, limit).map((issue) => {
    const path = issue.path.map(String).join(".");
    return `${path || "(root)"}: ${issue.message}`;
  });
}

/**
 * Keys starting with `$` (`$comment`, `$schema`) are documentation for the
 * human or agent editing the file. They are removed before validation, at any
 * depth, so strict schemas can still reject genuine typos.
 */
export function stripDollarKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripDollarKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([key]) => !key.startsWith("$"))
        .map(([key, inner]) => [key, stripDollarKeys(inner)]),
    );
  }
  return value;
}

/** Parse JSON text, drop `$` keys, validate. Throws ConfigFileError with every issue. */
export function parseConfigText<S extends z.ZodType>(text: string, schema: S, label: string): z.infer<S> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ConfigFileError(label, [`not valid JSON (${error instanceof Error ? error.message : String(error)})`]);
  }
  const result = schema.safeParse(stripDollarKeys(raw));
  if (!result.success) throw new ConfigFileError(label, formatZodIssues(result.error));
  return result.data;
}
