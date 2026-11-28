/**
 * Minimal argument parsing for the repo's command-line scripts. Accepts
 * `--flag`, `--key value` and `--key=value`; everything else is positional.
 * A flag listed in `booleans` never consumes the next argument.
 */

export interface ParsedArgs {
  positionals: string[];
  options: Record<string, string | true>;
}

export function parseArgs(argv: readonly string[], booleans: readonly string[] = []): ParsedArgs {
  const positionals: string[] = [];
  const options: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") continue;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const body = arg.slice(2);
    const eq = body.indexOf("=");
    if (eq !== -1) {
      options[body.slice(0, eq)] = body.slice(eq + 1);
      continue;
    }
    const next = argv[i + 1];
    if (!booleans.includes(body) && next !== undefined && !next.startsWith("--")) {
      options[body] = next;
      i += 1;
    } else {
      options[body] = true;
    }
  }
  return { positionals, options };
}

/** A string option, or undefined when absent or given as a bare flag. */
export function stringOption(args: ParsedArgs, name: string): string | undefined {
  const value = args.options[name];
  return typeof value === "string" ? value : undefined;
}

export function hasFlag(args: ParsedArgs, name: string): boolean {
  return args.options[name] !== undefined;
}

/** An integer option within bounds; throws a readable error otherwise. */
export function intOption(
  args: ParsedArgs,
  name: string,
  bounds: { min?: number; max?: number } = {},
): number | undefined {
  const raw = stringOption(args, name);
  if (raw === undefined) {
    if (args.options[name] === true) throw new Error(`--${name} needs a number`);
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isInteger(value)) throw new Error(`--${name} must be a whole number, got "${raw}"`);
  if (bounds.min !== undefined && value < bounds.min) throw new Error(`--${name} must be at least ${bounds.min}`);
  if (bounds.max !== undefined && value > bounds.max) throw new Error(`--${name} must be at most ${bounds.max}`);
  return value;
}

/** A comma-separated list option ("instant,digest"), lower-cased and trimmed. */
export function listOption(args: ParsedArgs, name: string): string[] | undefined {
  const raw = stringOption(args, name);
  if (raw === undefined) return undefined;
  return raw
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
}

const DURATION_UNITS_MS: Record<string, number> = {
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 7 * 86_400_000,
};

/**
 * "30m", "12h", "2d", "1w" as milliseconds. Throws on anything else, so a
 * typo never silently widens a query.
 */
export function parseDuration(text: string): number {
  const match = /^(\d+)\s*([mhdw])$/i.exec(text.trim());
  if (!match) throw new Error(`"${text}" is not a duration like 30m, 12h, 2d or 1w`);
  const amount = Number(match[1]);
  if (amount <= 0) throw new Error(`duration "${text}" must be positive`);
  return amount * DURATION_UNITS_MS[match[2].toLowerCase()];
}
