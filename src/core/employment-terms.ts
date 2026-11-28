/**
 * Deterministic employment-terms evidence: stated weekly hours, fixed-term or
 * contract wording, and a part-time, temporary or contract employment type.
 *
 * Evidence, never a verdict. The flags reach the scorer as pipeline flags so
 * it sees them named when it fills `contractOrTemp` and `hoursPerWeek`; the
 * scorer's own reading of the whole posting decides those fields.
 *
 * Pure string work: no clock, no I/O.
 */

export interface EmploymentTermsInput {
  title: string;
  descriptionHtml: string;
  /** The adapter's structured value, which is frequently "unknown". */
  employmentType?: string | null;
}

function toText(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/\s+/g, " ");
}

/** A stated weekly hours figure or range, most specific first. */
const HOURS_PATTERNS: RegExp[] = [
  /\b(\d{1,2})\s*(?:-|to|–)\s*(\d{1,2})\s*(?:\+\s*)?hours?\s*(?:per|a|\/)\s*week\b/i,
  /\b(?:up to|approximately|about|around|averaging)\s*(\d{1,2})\s*hours?\s*(?:per|a|\/)\s*week\b/i,
  /\b(\d{1,2})\s*hours?\s*(?:per|a|\/)\s*week\b/i,
];

/** Fixed-term and contract strings, in the shapes employers write them. */
const FIXED_TERM_PATTERNS: RegExp[] = [
  /\(\s*fixed[- ]term[^)]*\)/i,
  /\b\d{1,2}[- ]month\s+(?:fixed[- ]term|contract|assignment)\b/i,
  /\bfixed[- ]term\s+(?:contract|role|position)\b/i,
  /\(\s*contract(?:\s+role)?[^)]*\)/i,
  /\bcontract[- ]to[- ]hire\b/i,
  /\btemporary\s+(?:role|position|contract|assignment)\b/i,
];

const EMPLOYMENT_TYPES_FLAGGED = new Set(["part_time", "temporary", "contract", "contractor", "internship"]);

export function detectEmploymentTerms(input: EmploymentTermsInput): string[] {
  const haystack = `${input.title} ${toText(input.descriptionHtml)}`;
  const flags: string[] = [];

  for (const pattern of HOURS_PATTERNS) {
    const match = pattern.exec(haystack);
    if (match) {
      flags.push(`hours_stated:${match.slice(1).filter(Boolean).join("-")}`);
      break;
    }
  }
  if (FIXED_TERM_PATTERNS.some((pattern) => pattern.test(haystack))) flags.push("fixed_term");

  const employmentType = input.employmentType?.toLowerCase();
  if (employmentType && EMPLOYMENT_TYPES_FLAGGED.has(employmentType)) flags.push(`employment_type:${employmentType}`);
  return flags;
}
