import { eq } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "@/db/client";
import { ATS_TYPES, companies, COMPANY_TIERS } from "@/db/schema";
import { parseCsvRecords } from "./csv";
import { mapHeadersDeterministic, normalizeHeader, remapRecords } from "./csv-mapping";

/**
 * Dedup normalizers: the operator re-uploads their evolving master list and
 * only genuinely-new companies may insert. A row is a duplicate when its
 * normalized NAME or normalized CAREERS URL matches an existing company.
 * Existing rows are never updated by import — UI edits (tier, tags, pause)
 * are the operator's and must survive re-uploads.
 *
 * The name normalizer now lives in core/identity.ts and strips a much wider
 * suffix set, so "Arctic Wolf Networks" resolves to the watchlist row "Arctic
 * Wolf" and its recorded layoff note reaches the scoring model. Re-exported
 * here so existing importers keep resolving.
 */
export { normalizeCompanyName } from "./identity";
import { normalizeCompanyName } from "./identity";

export function normalizeCareersUrl(url: string): string {
  return url
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/\/+$/, "");
}

/**
 * Watchlist CSV ingestion (docs/history/DESIGN.md §11). Used by scripts/seed-watchlist.ts
 * now and by the dashboard bulk import in PR-6.
 *
 * CSV columns: name,careers_url,tier,industry_tags,stage,notes with optional
 * ats_type,ats_slug,owner. Rows that don't carry their own ats_type/ats_slug go
 * through the ATS resolver (§5.2); resolver misses are inserted with
 * status=resolve_failed for manual review in the UI.
 */

export const watchlistRowSchema = z.object({
  name: z.string().min(1),
  careers_url: z.url(),
  tier: z.enum(COMPANY_TIERS).default("B"),
  industry_tags: z.string().default(""),
  stage: z.string().default(""),
  notes: z.string().default(""),
  ats_type: z
    .union([z.enum(ATS_TYPES), z.literal("")])
    .default("")
    .transform((v) => (v === "" ? null : v)),
  ats_slug: z
    .string()
    .default("")
    .transform((v) => (v === "" ? null : v)),
  /** The operator's ownership override; empty leaves it to the model. */
  owner: z
    .union([z.enum(["independent", "public", "pe_lean_cut", "pe_other", "unknown"]), z.literal("")])
    .default("")
    .transform((v) => (v === "" ? null : v)),
});

export type WatchlistIngestResult = {
  /** Data rows in the file (after the header). Every row is accounted for in the counts below. */
  totalRows: number;
  inserted: number;
  skippedExisting: number;
  /** Skipped-duplicate breakdown + the names involved (capped), for the import report. */
  skippedByName: number;
  skippedByUrl: number;
  skippedNames: string[];
  resolved: number;
  resolveFailed: number;
  /**
   * True when the network-resolution time budget ran out before every new
   * row was attempted — the remainder sit in the resolve queue and the
   * poll tick retries them in the background.
   */
  resolveBudgetExhausted: boolean;
  invalid: Array<{ line: number; message: string }>;
  /** How the CSV's columns were recognized. */
  mapping: "exact" | "aliased" | "llm" | "unmapped";
};

export interface IngestOptions {
  /**
   * Run the ATS resolver for rows lacking ats_type/ats_slug (default true).
   * Disable for offline ingestion of fully-specified CSVs.
   */
  resolve?: boolean;
  /** Allow the Haiku column-mapping fallback (default true). */
  allowLlmMapping?: boolean;
  /**
   * Wall-clock budget for the network-resolution phase. Inserts are never
   * budgeted — every valid row lands regardless — but careers-page fetches
   * and slug probes can take 30s+ per company, and an unbounded loop is
   * what silently killed a 328-row import at the platform's function
   * timeout. Unresolved remainder → resolve queue + poll-tick retries.
   */
  resolveBudgetMs?: number;
}

const SKIPPED_NAMES_CAP = 100;

export async function ingestWatchlistCsv(
  csvText: string,
  options: IngestOptions = {},
): Promise<WatchlistIngestResult> {
  const shouldResolve = options.resolve ?? true;
  const db = getDb();
  let records = parseCsvRecords(csvText);
  const result: WatchlistIngestResult = {
    totalRows: records.length,
    inserted: 0,
    skippedExisting: 0,
    skippedByName: 0,
    skippedByUrl: 0,
    skippedNames: [],
    resolved: 0,
    resolveFailed: 0,
    resolveBudgetExhausted: false,
    invalid: [],
    mapping: "exact",
  };
  if (records.length === 0) return result;

  // Column recognition: exact seed format → header aliases (the operator's
  // research format) → one small Haiku call as a last resort (columns only;
  // values stay deterministic). See src/core/csv-mapping.ts.
  const headers = Object.keys(records[0]);
  const headerSet = new Set(headers.map(normalizeHeader));
  if (!(headerSet.has("name") && headerSet.has("careers_url"))) {
    const deterministic = mapHeadersDeterministic(headers);
    let map = deterministic.complete ? deterministic.map : null;
    result.mapping = deterministic.complete ? "aliased" : "unmapped";
    if (!map && (options.allowLlmMapping ?? true)) {
      const { mapHeadersWithLlm } = await import("@/llm/csv-mapper");
      map = await mapHeadersWithLlm(headers, records.slice(0, 3));
      if (map) result.mapping = "llm";
    }
    if (!map) {
      result.invalid = records.map((_, i) => ({
        line: i + 2,
        message: `could not identify name/careers_url columns (headers: ${headers.join(", ")})`,
      }));
      return result;
    }
    records = remapRecords(records, map);
  } else if (headers.includes("tier") || headers.includes("stage")) {
    // Exact-format files still get value coercion (tier "1"/"2A", bare urls).
    const exact = mapHeadersDeterministic(headers);
    records = remapRecords(records, exact.map);
  }

  // One pass over existing companies; sets grow as rows insert so
  // duplicates *within* the uploaded file dedupe too.
  const existing = await db
    .select({ name: companies.name, careersUrl: companies.careersUrl })
    .from(companies);
  const knownNames = new Set(existing.map((c) => normalizeCompanyName(c.name)));
  const knownUrls = new Set(existing.map((c) => normalizeCareersUrl(c.careersUrl)));

  // ── Phase A: capture every valid row, zero network ──────────────────────
  // Inserts must never race a function timeout: rows carrying their own ats
  // columns or a directly-recognizable ATS URL (pure regex via the adapters'
  // detect) go in pollable; everything else lands in the resolve queue and
  // is upgraded by phase B / the poll-tick background pass.
  const { ensureAdaptersRegistered, listAdapters } = await import("@/adapters");
  ensureAdaptersRegistered();
  const adapters = shouldResolve ? listAdapters() : [];

  const needsResolve: Array<{ id: string; name: string; careersUrl: string }> = [];

  for (const [index, record] of records.entries()) {
    const parsed = watchlistRowSchema.safeParse(record);
    if (!parsed.success) {
      result.invalid.push({
        line: index + 2, // 1-based, after the header row
        message: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
      });
      continue;
    }
    const row = parsed.data;

    // Dedup: normalized name OR normalized careers URL already known →
    // skip (the master-list re-upload case; §11 idempotency, widened).
    const nameKey = normalizeCompanyName(row.name);
    const urlKey = normalizeCareersUrl(row.careers_url);
    if (knownNames.has(nameKey) || knownUrls.has(urlKey)) {
      result.skippedExisting += 1;
      if (knownNames.has(nameKey)) result.skippedByName += 1;
      else result.skippedByUrl += 1;
      if (result.skippedNames.length < SKIPPED_NAMES_CAP) result.skippedNames.push(row.name);
      continue;
    }
    knownNames.add(nameKey);
    knownUrls.add(urlKey);

    let atsType = row.ats_type;
    let atsSlug = row.ats_slug;
    if (atsType === null || atsSlug === null) {
      // Stage-1 detection only: the URL itself is an ATS URL (regex, no I/O).
      for (const adapter of adapters) {
        const detected = await adapter.detect(row.careers_url);
        if (detected) {
          atsType = detected.atsType;
          atsSlug = detected.atsSlug;
          result.resolved += 1;
          break;
        }
      }
    }

    const hasAts = atsType !== null && atsSlug !== null;
    const [created] = await db
      .insert(companies)
      .values({
        name: row.name,
        careersUrl: row.careers_url,
        atsType: atsType ?? "unknown",
        atsSlug: atsSlug,
        tier: row.tier,
        industryTags: row.industry_tags
          .split(";")
          .map((t) => t.trim())
          .filter(Boolean),
        stage: row.stage || null,
        notes: row.notes || null,
        owner: row.owner,
        status: hasAts ? "active" : "resolve_failed",
      })
      .returning({ id: companies.id });
    result.inserted += 1;
    if (!hasAts) {
      needsResolve.push({ id: created.id, name: row.name, careersUrl: row.careers_url });
    }
  }

  // ── Phase B: network resolution under a wall-clock budget ───────────────
  let phaseBResolved = 0;
  if (shouldResolve && needsResolve.length > 0) {
    const budgetMs = options.resolveBudgetMs ?? 50_000;
    const deadline = Date.now() + budgetMs;
    // Lazy import keeps offline callers (tests, PR-1 smoke) network-free.
    const { resolveAts } = await import("@/adapters/resolver");
    for (const pending of needsResolve) {
      if (Date.now() >= deadline) {
        result.resolveBudgetExhausted = true;
        break;
      }
      const detected = await resolveAts({ name: pending.name, careersUrl: pending.careersUrl });
      if (detected) {
        await db
          .update(companies)
          .set({ atsType: detected.atsType, atsSlug: detected.atsSlug, status: "active" })
          .where(eq(companies.id, pending.id));
        phaseBResolved += 1;
        result.resolved += 1;
      } else {
        await db
          .update(companies)
          .set({ resolveAttempts: 1 })
          .where(eq(companies.id, pending.id));
      }
    }
  }
  result.resolveFailed = needsResolve.length - phaseBResolved;

  // Server-side audit trail: every row of an upload accounted for by reason.
  console.log(
    `csv import: ${result.totalRows} rows → ${result.inserted} inserted (${result.resolved} resolved, ${result.resolveFailed} to queue${result.resolveBudgetExhausted ? ", budget exhausted" : ""}) · ${result.skippedExisting} duplicates (${result.skippedByName} by name, ${result.skippedByUrl} by url) · ${result.invalid.length} invalid · mapping=${result.mapping}`,
  );
  if (result.skippedNames.length > 0) {
    console.log(`csv import duplicates skipped: ${result.skippedNames.join(" | ")}`);
  }
  for (const inv of result.invalid.slice(0, 50)) {
    console.log(`csv import invalid line ${inv.line}: ${inv.message}`);
  }

  return result;
}

/** Give up background retries after this many resolver misses; the company stays in the queue for manual action. */
export const MAX_RESOLVE_ATTEMPTS = 5;

export type QueueResolutionSummary = {
  attempted: number;
  resolved: number;
  /** Queue rows still eligible for future background attempts. */
  remaining: number;
};

/**
 * Background pass over the resolve queue, run from the poll tick: pick the
 * least-tried unresolved companies and attempt full ATS resolution under a
 * time budget. Converges an import's queue within hours with no operator
 * effort; companies that miss MAX_RESOLVE_ATTEMPTS times are left for
 * manual resolution in the UI.
 */
export async function resolveQueuedCompanies(
  options: { limit?: number; budgetMs?: number } = {},
): Promise<QueueResolutionSummary> {
  const limit = options.limit ?? 3;
  const budgetMs = options.budgetMs ?? 45_000;
  const db = getDb();
  const { and, asc, lt, sql } = await import("drizzle-orm");

  const queue = await db
    .select({
      id: companies.id,
      name: companies.name,
      careersUrl: companies.careersUrl,
      resolveAttempts: companies.resolveAttempts,
    })
    .from(companies)
    .where(
      and(eq(companies.status, "resolve_failed"), lt(companies.resolveAttempts, MAX_RESOLVE_ATTEMPTS)),
    )
    .orderBy(asc(companies.resolveAttempts), asc(companies.createdAt))
    .limit(limit);

  const [{ eligible }] = await db
    .select({ eligible: sql<number>`count(*)::int` })
    .from(companies)
    .where(
      and(eq(companies.status, "resolve_failed"), lt(companies.resolveAttempts, MAX_RESOLVE_ATTEMPTS)),
    );

  const summary: QueueResolutionSummary = { attempted: 0, resolved: 0, remaining: eligible };
  if (queue.length === 0) return summary;

  const { resolveAts } = await import("@/adapters/resolver");
  const deadline = Date.now() + budgetMs;
  for (const company of queue) {
    if (Date.now() >= deadline) break;
    summary.attempted += 1;
    const detected = await resolveAts({ name: company.name, careersUrl: company.careersUrl });
    if (detected) {
      await db
        .update(companies)
        .set({ atsType: detected.atsType, atsSlug: detected.atsSlug, status: "active" })
        .where(eq(companies.id, company.id));
      summary.resolved += 1;
      summary.remaining -= 1;
    } else {
      const attempts = company.resolveAttempts + 1;
      await db
        .update(companies)
        .set({ resolveAttempts: attempts })
        .where(eq(companies.id, company.id));
      if (attempts >= MAX_RESOLVE_ATTEMPTS) summary.remaining -= 1;
    }
  }
  if (summary.attempted > 0) {
    console.log(
      `resolve queue background pass: ${summary.resolved}/${summary.attempted} resolved, ${summary.remaining} still eligible`,
    );
  }
  return summary;
}
