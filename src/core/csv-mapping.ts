/**
 * Watchlist CSV column mapping + value coercion — makes the import robust
 * to the operator's evolving master-list format instead of demanding the
 * exact seed-format header. Deterministic aliases cover the known research
 * format (company_name / ats_platform / ats_token / sector_tags …); an LLM
 * column-mapping fallback (src/llm/csv-mapper.ts) handles headers neither
 * list anticipates. Values (tier 1/2A/2B/3, stage A/B/C+, protocol-less
 * URLs) are coerced deterministically — never by the model.
 */

export const CANONICAL_FIELDS = [
  "name",
  "careers_url",
  "tier",
  "industry_tags",
  "stage",
  "notes",
  "ats_type",
  "ats_slug",
  "owner",
] as const;
export type CanonicalField = (typeof CANONICAL_FIELDS)[number];
export type ColumnMap = Record<CanonicalField, string | null>;

const HEADER_ALIASES: Record<CanonicalField, string[]> = {
  name: ["name", "company_name", "company", "employer"],
  careers_url: [
    "careers_url",
    "careers_page",
    "careers",
    "jobs_url",
    "job_board_url",
    "board_url",
    "url",
  ],
  tier: ["tier", "priority"],
  industry_tags: ["industry_tags", "sector_tags", "tags", "industries", "sectors"],
  stage: ["stage", "company_stage", "funding_stage"],
  notes: ["notes", "note", "comments", "fit_rationale", "rationale"],
  ats_type: ["ats_type", "ats_platform", "ats", "platform"],
  ats_slug: ["ats_slug", "ats_token", "ats_id", "board_token", "board_slug"],
  owner: ["owner", "ownership"],
};

export function normalizeHeader(header: string): string {
  return header.toLowerCase().trim().replace(/[\s-]+/g, "_");
}

export interface MappingResult {
  map: ColumnMap;
  /** name + careers_url resolved — the minimum to import anything. */
  complete: boolean;
}

export function mapHeadersDeterministic(headers: string[]): MappingResult {
  const normalized = new Map(headers.map((h) => [normalizeHeader(h), h]));
  const map = Object.fromEntries(CANONICAL_FIELDS.map((f) => [f, null])) as ColumnMap;
  for (const field of CANONICAL_FIELDS) {
    for (const alias of HEADER_ALIASES[field]) {
      const original = normalized.get(alias);
      if (original !== undefined) {
        map[field] = original;
        break;
      }
    }
  }
  return { map, complete: map.name !== null && map.careers_url !== null };
}

// ---------------------------------------------------------------------------
// Value coercions (deterministic only)
// ---------------------------------------------------------------------------

export function coerceTier(value: string): "A" | "B" | "W" {
  const v = value.trim().toLowerCase().replace(/^tier\s*/, "");
  if (/^(a|1|2a)$/.test(v)) return "A";
  if (/^(w|watch)$/.test(v)) return "W"; // watch tier → slowest cadence
  return "B"; // 2b, 3, b, blank, anything else → the slower cadence
}

const STAGE_MAP: Record<string, string> = {
  seed: "seed",
  "pre-seed": "seed",
  preseed: "seed",
  a: "series_a",
  series_a: "series_a",
  "series a": "series_a",
  b: "series_b",
  series_b: "series_b",
  "series b": "series_b",
  c: "growth",
  "c+": "growth",
  series_c: "growth",
  "series c": "growth",
  growth: "growth",
  public: "public",
};

export function coerceStage(value: string): string {
  return STAGE_MAP[value.trim().toLowerCase()] ?? "";
}

/** Every board-pollable ATS (mirrors ATS_TYPES minus "unknown"). */
const KNOWN_ATS = new Set([
  "greenhouse",
  "lever",
  "ashby",
  "breezy",
  "smartrecruiters",
  "workday",
]);

export function coerceAtsType(value: string): string {
  const v = value.trim().toLowerCase();
  return KNOWN_ATS.has(v) ? v : ""; // "custom"/unknown → resolver decides
}

/**
 * The operator's ownership override: one of the judge's
 * `ownership` values, or "" to leave ownership to the model. Anything else is
 * dropped rather than guessed.
 */
const OWNER_VALUES = new Set(["independent", "public", "pe_lean_cut", "pe_other", "unknown"]);
export function coerceOwner(value: string): string {
  const v = value.trim().toLowerCase();
  return OWNER_VALUES.has(v) ? v : "";
}

export function coerceUrl(value: string): string {
  const v = value.trim();
  if (!v) return v;
  return /^https?:\/\//i.test(v) ? v : `https://${v}`;
}

/** Re-key raw records to canonical fields and coerce values. */
export function remapRecords(
  records: Array<Record<string, string>>,
  map: ColumnMap,
): Array<Record<string, string>> {
  const get = (record: Record<string, string>, field: CanonicalField) =>
    map[field] ? (record[map[field]!] ?? "").trim() : "";
  return records.map((record) => {
    let atsType = coerceAtsType(get(record, "ats_type"));
    let atsSlug = atsType ? get(record, "ats_slug") : "";
    // Workday coordinates are "{tenant}/{wd}/{site}" (see adapters/workday.ts).
    // A bare site name from a research export would poll-crash, so drop the
    // pair and let URL detection / the resolver derive the real coordinates.
    if (atsType === "workday" && atsSlug.split("/").filter(Boolean).length !== 3) {
      atsType = "";
      atsSlug = "";
    }
    return {
      name: get(record, "name"),
      careers_url: coerceUrl(get(record, "careers_url")),
      tier: coerceTier(get(record, "tier")),
      industry_tags: get(record, "industry_tags"),
      stage: coerceStage(get(record, "stage")),
      // Notes reach the scoring prompt, and the operator's longest real notes
      // (placement history, watch reasons) run past 400 characters, which cut
      // two of them mid-word. Still bounded.
      notes: get(record, "notes").slice(0, 2000),
      ats_type: atsType,
      // a slug is only meaningful alongside a pollable ats_type
      ats_slug: atsSlug,
      owner: coerceOwner(get(record, "owner")),
    };
  });
}
