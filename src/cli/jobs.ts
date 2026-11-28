import type { JOB_ROUTES, JOB_STATUSES } from "@/db/schema";
import { hasFlag, intOption, listOption, parseDuration, stringOption, type ParsedArgs } from "./args";

/**
 * The pure half of `npm run jobs`: option parsing, status mapping and text
 * output. The queries live in `jobs-db.ts`.
 */

export const JOB_ROUTE_VALUES = ["instant", "digest", "none"] as const satisfies readonly (typeof JOB_ROUTES)[number][];
export const JOB_STATUS_VALUES = [
  "new",
  "alerted",
  "digested",
  "applied",
  "dismissed",
  "archived",
] as const satisfies readonly (typeof JOB_STATUSES)[number][];

/**
 * What `jobs status <id> <value>` sets. A job has two independent fields:
 * the pipeline status (new, applied, dismissed, archived) and an optional
 * application-funnel stage (saved, applied, interviewing, offer, rejected)
 * shown on the dashboard's Funnel board. "applied" sets the pipeline status,
 * which also files the job under Applied on the funnel when it has no stage.
 */
export type StatusTarget =
  | { field: "status"; value: "new" | "applied" | "dismissed" | "archived" }
  | { field: "trackStatus"; value: "saved" | "interviewing" | "offer" | "rejected" | null };

export const STATUS_TARGETS = [
  "applied",
  "dismissed",
  "archived",
  "new",
  "saved",
  "interviewing",
  "offer",
  "rejected",
  "untrack",
] as const;

export function parseStatusTarget(raw: string | undefined): StatusTarget {
  const value = (raw ?? "").trim().toLowerCase();
  switch (value) {
    case "applied":
    case "dismissed":
    case "archived":
    case "new":
      return { field: "status", value };
    case "saved":
    case "interviewing":
    case "offer":
    case "rejected":
      return { field: "trackStatus", value };
    case "untrack":
      return { field: "trackStatus", value: null };
    default:
      throw new Error(`unknown status "${raw ?? ""}" (expected one of: ${STATUS_TARGETS.join(", ")})`);
  }
}

export const LAST_REVIEW_KEY = "cliLastReviewAt";

export interface ListFilters {
  /**
   * Jobs scored (or, when unscored, first seen) at or after this. "last-review"
   * means since the last review, resolved by the caller.
   */
  since: Date | "last-review";
  minScore?: number;
  routes?: Array<(typeof JOB_ROUTE_VALUES)[number]>;
  statuses?: Array<(typeof JOB_STATUS_VALUES)[number]>;
  track?: string;
  company?: string;
  text?: string;
  /** Include unscored jobs (filtered out, awaiting a score, or never passed). */
  all: boolean;
  limit: number;
}

function checkedList<T extends string>(values: string[] | undefined, allowed: readonly T[], name: string): T[] | undefined {
  if (!values) return undefined;
  for (const value of values) {
    if (!(allowed as readonly string[]).includes(value)) {
      throw new Error(`--${name} "${value}" is not one of ${allowed.join(", ")}`);
    }
  }
  return values as T[];
}

export function parseListFilters(args: ParsedArgs, now: Date): ListFilters {
  const sinceRaw = stringOption(args, "since") ?? "7d";
  return {
    since: sinceRaw === "last-review" ? "last-review" : new Date(now.getTime() - parseDuration(sinceRaw)),
    minScore: intOption(args, "min-score", { min: 1, max: 10 }),
    routes: checkedList(listOption(args, "route"), JOB_ROUTE_VALUES, "route"),
    statuses: checkedList(listOption(args, "status"), JOB_STATUS_VALUES, "status"),
    track: stringOption(args, "track"),
    company: stringOption(args, "company"),
    text: stringOption(args, "text"),
    all: hasFlag(args, "all"),
    limit: intOption(args, "limit", { min: 1, max: 500 }) ?? 25,
  };
}

/** A full uuid, or a hex prefix of at least six characters. */
export function parseJobIdArg(raw: string | undefined): { exact: string } | { prefix: string } {
  const value = (raw ?? "").trim().toLowerCase();
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)) return { exact: value };
  if (/^[0-9a-f]{6,}$/.test(value) || /^[0-9a-f]{8}-[0-9a-f-]*$/.test(value)) return { prefix: value };
  throw new Error(`"${raw ?? ""}" is not a job id (a uuid, or its first 6+ characters)`);
}

/** Description HTML as readable text. */
/**
 * Remove C0/C1 control characters except newline and tab. Job titles,
 * companies and bodies are scraped from the web; printed raw, an embedded
 * escape sequence could rewrite the terminal (or what an agent reads from it).
 * JSON output needs no such step: JSON.stringify escapes them.
 */
export function stripControlChars(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

export function htmlToText(html: string): string {
  return stripControlChars(html)
    .replace(/<\s*(script|style)[^>]*>[\s\S]*?<\/\s*\1\s*>/gi, "")
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\s*li[^>]*>/gi, "\n- ")
    .replace(/<\/\s*(p|div|h[1-6]|ul|ol|tr|section)\s*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export interface JobListRow {
  id: string;
  title: string;
  company: string;
  score: number | null;
  modelScore: number | null;
  track: string | null;
  route: string | null;
  status: string;
  trackStatus: string | null;
  filterOutcome: string | null;
  workplaceType: string;
  locations: string[];
  pay: string | null;
  postedAt: string | null;
  firstSeenAt: string;
  applyUrl: string;
  rationale: string | null;
}

export function formatPay(row: { compMin: number | null; compMax: number | null; compCurrency: string | null; compPeriod: string | null }): string | null {
  if (row.compMin === null && row.compMax === null) return null;
  const amount = (value: number | null) => (value === null ? "?" : value.toLocaleString("en-US"));
  const range = row.compMin === row.compMax || row.compMax === null ? amount(row.compMin) : `${amount(row.compMin)}-${amount(row.compMax)}`;
  return `${range} ${row.compCurrency ?? ""}${row.compPeriod ? `/${row.compPeriod}` : ""}`.replace(/\s+/g, " ").trim();
}

export function formatJobList(rows: JobListRow[], since: Date): string {
  if (rows.length === 0) return `No matching jobs scored (or, if unscored, first seen) since ${since.toISOString()}.`;
  const lines = rows.map((row) => {
    const score = row.score === null ? " -" : String(row.score).padStart(2);
    const meta = [row.route ?? row.filterOutcome ?? "unscored", row.status, row.trackStatus, row.track && row.track !== "main" ? row.track : null]
      .filter(Boolean)
      .join(" · ");
    return `${score}  ${row.id.slice(0, 8)}  ${row.title} — ${row.company}  [${meta}]${row.pay ? `  ${row.pay}` : ""}`;
  });
  lines.push("", `${rows.length} job${rows.length === 1 ? "" : "s"} scored (or, if unscored, first seen) since ${since.toISOString()}. Details: npm run jobs -- show <id>`);
  return stripControlChars(lines.join("\n"));
}
