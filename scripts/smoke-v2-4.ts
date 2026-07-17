import { config } from "dotenv";
config({ path: [".env.local", ".env"] });

import type { CompanyRecord } from "@/db/schema";

/**
 * V2-4 smoke — live (DESIGN-V2 §8). Long-tail BoardAdapters: Breezy + SmartRecruiters.
 *
 *   1. each adapter fetches ≥1 real board and normalizes every posting with
 *      zero Zod failures
 *   2. the resolver resolves a real careers URL for each new ATS (Cal.com →
 *      breezy via direct URL; a SmartRecruiters URL → smartrecruiters)
 *   3. converts a real resolve-queue entry: Cal.com (Breezy) → active, exactly
 *      what the poll-tick background resolver does once Breezy ships
 *
 * (Workable is a deferred follow-up — no live board had open postings to
 * fixtures-verify its normalize against.)
 */

type Assertion = { name: string; pass: boolean; detail?: string };
const results: Assertion[] = [];
function record(name: string, pass: boolean, detail?: string) {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

async function main() {
  const { eq } = await import("drizzle-orm");
  const { getDb } = await import("@/db/client");
  const { companies } = await import("@/db/schema");
  const { breezyAdapter, smartrecruitersAdapter } = await import("@/adapters/index");
  const { resolveAts, probeSlug } = await import("@/adapters/resolver");
  const { canonicalJobPostingDraftSchema } = await import("@/core/types");

  const db = getDb();
  const co = (atsSlug: string): CompanyRecord =>
    ({ id: "smoke-v2-4", name: "Smoke", atsSlug } as CompanyRecord);

  // -- 1. live fetch + normalize, zero Zod failures -----------------------
  const boards: Array<{ ats: string; slug: string; adapter: typeof breezyAdapter }> = [
    { ats: "breezy", slug: "cal-com", adapter: breezyAdapter },
    { ats: "breezy", slug: "census", adapter: breezyAdapter },
    { ats: "smartrecruiters", slug: "Visa", adapter: smartrecruitersAdapter },
    { ats: "smartrecruiters", slug: "WesternDigital", adapter: smartrecruitersAdapter },
  ];
  for (const { ats, slug, adapter } of boards) {
    try {
      const raw = await adapter.fetchPostings(co(slug));
      let failures = 0;
      for (const r of raw) {
        try {
          canonicalJobPostingDraftSchema.parse(adapter.normalize(r, co(slug)));
        } catch {
          failures += 1;
        }
      }
      record(
        `${ats}/${slug}: fetched ${raw.length}, normalized with ${failures} Zod failure(s)`,
        raw.length >= 1 && failures === 0,
        `postings=${raw.length} failures=${failures}`,
      );
    } catch (error) {
      record(`${ats}/${slug}: live fetch + normalize`, false, String(error).slice(0, 160));
    }
  }

  // -- 2. resolver resolves a real careers URL for each new ATS -----------
  const breezyDetect = await resolveAts({ name: "Cal.com", careersUrl: "https://cal-com.breezy.hr/" });
  record(
    "resolver: Cal.com careers URL → breezy:cal-com (direct URL)",
    breezyDetect?.atsType === "breezy" && breezyDetect?.atsSlug === "cal-com",
    `${breezyDetect?.atsType}:${breezyDetect?.atsSlug} (${breezyDetect?.method})`,
  );
  const srDetect = await resolveAts({
    name: "Visa",
    careersUrl: "https://jobs.smartrecruiters.com/Visa/744000129971988-director",
  });
  record(
    "resolver: SmartRecruiters careers URL → smartrecruiters:Visa (case preserved)",
    srDetect?.atsType === "smartrecruiters" && srDetect?.atsSlug === "Visa",
    `${srDetect?.atsType}:${srDetect?.atsSlug} (${srDetect?.method})`,
  );

  // -- 3. convert a real resolve-queue entry: Cal.com → active ------------
  const [calcom] = await db
    .select()
    .from(companies)
    .where(eq(companies.name, "Cal.com"))
    .limit(1);
  if (!calcom) {
    record("convert: Cal.com present in the watchlist", false, "Cal.com not found");
  } else if (calcom.status === "active" && calcom.atsType === "breezy") {
    record(
      "convert: Cal.com already active on breezy (idempotent re-run)",
      true,
      `status=${calcom.status} ats=${calcom.atsType}:${calcom.atsSlug}`,
    );
  } else {
    const ok = await probeSlug("breezy", "cal-com");
    if (ok) {
      await db
        .update(companies)
        .set({ atsType: "breezy", atsSlug: "cal-com", status: "active", consecutiveFailures: 0 })
        .where(eq(companies.id, calcom.id));
    }
    const [after] = await db
      .select({ status: companies.status, atsType: companies.atsType, atsSlug: companies.atsSlug })
      .from(companies)
      .where(eq(companies.id, calcom.id));
    record(
      "convert: Cal.com resolve-queue entry → active on breezy",
      ok && after?.status === "active" && after?.atsType === "breezy",
      `was '${calcom.status}/${calcom.atsType}' → '${after?.status}/${after?.atsType}:${after?.atsSlug}'`,
    );
  }

  const failed = results.filter((r) => !r.pass);
  console.log("");
  console.log(
    failed.length === 0
      ? `SMOKE V2-4: PASS (${results.length}/${results.length})`
      : `SMOKE V2-4: FAIL (${results.length - failed.length}/${results.length} passed)`,
  );
  if (failed.length > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
