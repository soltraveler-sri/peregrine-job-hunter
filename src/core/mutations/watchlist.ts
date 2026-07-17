import { and, eq } from "drizzle-orm";
import { resolveAts, probeSlug } from "@/adapters/resolver";
import type { AtsType, DetectResult } from "@/adapters/types";
import { getDb, type Db } from "@/db/client";
import { companies, type CompanyRecord, type COMPANY_STATUSES, type COMPANY_TIERS } from "@/db/schema";

export type CompanyTier = (typeof COMPANY_TIERS)[number];
export type CompanyStatus = (typeof COMPANY_STATUSES)[number];

export interface AddCompanyInput { name?: string; careersUrl: string; tier: CompanyTier }
export interface UpdateCompanyInput { id: string; tier: CompanyTier; status: Extract<CompanyStatus, "active" | "paused">; industryTags: string[] }
export interface RetryResolveInput { id: string; atsType: AtsType; atsSlug: string }
export interface PromoteCompanyInput { id: string; tier: CompanyTier }
export interface DismissDiscoveredInput { id: string }

export interface CompanyEditablePrior { tier: CompanyTier; status: CompanyStatus; industryTags: string[] }
export interface CompanyResolutionPrior { atsType: CompanyRecord["atsType"]; atsSlug: string | null; status: CompanyStatus; consecutiveFailures: number }
export interface CompanyPromotionPrior extends CompanyResolutionPrior { tier: CompanyTier }

const fallbackName = (careersUrl: string) => careersUrl.replace(/^https?:\/\/(www\.)?/, "").split(/[/.]/)[0];

export async function addCompanyMutation(
  input: AddCompanyInput,
  db: Db = getDb(),
  detect: (input: { name?: string; careersUrl: string }) => Promise<DetectResult | null> = resolveAts,
): Promise<{ row: CompanyRecord; detected: DetectResult | null }> {
  const detected = await detect({ name: input.name || undefined, careersUrl: input.careersUrl });
  const [row] = await db.insert(companies).values({
    name: input.name || fallbackName(input.careersUrl), careersUrl: input.careersUrl,
    atsType: detected?.atsType ?? "unknown", atsSlug: detected?.atsSlug ?? null,
    tier: input.tier, status: detected ? "active" : "resolve_failed",
  }).returning();
  return { row, detected };
}

export async function deleteCompanyMutation(id: string, db: Db = getDb()): Promise<CompanyRecord | null> {
  const [row] = await db.delete(companies).where(eq(companies.id, id)).returning();
  return row ?? null;
}

export async function updateCompanyMutation(input: UpdateCompanyInput, db: Db = getDb()): Promise<{ row: CompanyRecord; prior: CompanyEditablePrior } | null> {
  const [prior] = await db.select({ tier: companies.tier, status: companies.status, industryTags: companies.industryTags }).from(companies).where(eq(companies.id, input.id)).limit(1);
  if (!prior) return null;
  const [row] = await db.update(companies).set({ tier: input.tier, status: input.status, industryTags: input.industryTags }).where(eq(companies.id, input.id)).returning();
  return row ? { row, prior } : null;
}

export async function retryResolveMutation(
  input: RetryResolveInput,
  db: Db = getDb(),
  probe: (atsType: AtsType, slug: string) => Promise<boolean> = probeSlug,
): Promise<{ ok: boolean; row: CompanyRecord | null; prior: CompanyResolutionPrior | null }> {
  const ok = await probe(input.atsType, input.atsSlug);
  if (!ok) return { ok, row: null, prior: null };
  const [prior] = await db.select({ atsType: companies.atsType, atsSlug: companies.atsSlug, status: companies.status, consecutiveFailures: companies.consecutiveFailures }).from(companies).where(eq(companies.id, input.id)).limit(1);
  if (!prior) return { ok, row: null, prior: null };
  const [row] = await db.update(companies).set({ atsType: input.atsType, atsSlug: input.atsSlug, status: "active", consecutiveFailures: 0 }).where(eq(companies.id, input.id)).returning();
  return { ok, row: row ?? null, prior };
}

export async function promoteCompanyMutation(
  input: PromoteCompanyInput,
  db: Db = getDb(),
  detect: (input: { name?: string; careersUrl: string }) => Promise<DetectResult | null> = resolveAts,
): Promise<{ row: CompanyRecord; prior: CompanyPromotionPrior; detected: DetectResult | null } | null> {
  const [company] = await db.select().from(companies).where(eq(companies.id, input.id)).limit(1);
  if (!company || company.status !== "discovered") return null;
  const detected = await detect({ name: company.name, careersUrl: company.careersUrl });
  const prior = { tier: company.tier, atsType: company.atsType, atsSlug: company.atsSlug, status: company.status, consecutiveFailures: company.consecutiveFailures };
  const [row] = await db.update(companies).set({ tier: input.tier, atsType: detected?.atsType ?? company.atsType, atsSlug: detected?.atsSlug ?? company.atsSlug, status: detected ? "active" : "resolve_failed", consecutiveFailures: 0 }).where(eq(companies.id, input.id)).returning();
  return row ? { row, prior, detected } : null;
}

export async function dismissDiscoveredMutation(input: DismissDiscoveredInput, db: Db = getDb()): Promise<{ row: CompanyRecord; prior: Pick<CompanyRecord, "status"> } | null> {
  const [prior] = await db.select({ status: companies.status }).from(companies).where(eq(companies.id, input.id)).limit(1);
  if (!prior || prior.status !== "discovered") return null;
  const [row] = await db.update(companies).set({ status: "ignored" }).where(and(eq(companies.id, input.id), eq(companies.status, "discovered"))).returning();
  return row ? { row, prior } : null;
}

export async function restoreCompanyFields(id: string, prior: Partial<CompanyRecord>, db: Db = getDb()): Promise<CompanyRecord | null> {
  const [row] = await db.update(companies).set(prior).where(eq(companies.id, id)).returning();
  return row ?? null;
}
