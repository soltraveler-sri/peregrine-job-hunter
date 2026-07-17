import { config } from "dotenv";
config({ path: [".env.local", ".env"] });

import type { CompanyRecord } from "@/db/schema";

/**
 * V2-6 smoke — live (DESIGN-V2 §8). Workday BoardAdapter (paginated CXS API).
 * Read-only (no DB writes): fetches real tenants over the network.
 *
 *   1. fetch 2 real tenants (Etsy, Turo), ≥1 job each, zero Zod failures,
 *      pagination exercised (total > one page)
 *   2. lazy/capped descriptions: the newest postings carry a real description +
 *      startDate→postedAt; demonstrated stable across two simulated cycles
 *   3. resolver resolves a real myworkdayjobs URL → workday:tenant/wd/site
 */

type Assertion = { name: string; pass: boolean; detail?: string };
const results: Assertion[] = [];
function record(name: string, pass: boolean, detail?: string) {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

async function main() {
  const { workdayAdapter } = await import("@/adapters/index");
  const { resolveAts } = await import("@/adapters/resolver");
  const { canonicalJobPostingDraftSchema } = await import("@/core/types");

  const co = (atsSlug: string): CompanyRecord => ({ id: "smoke-v2-6", name: "Smoke", atsSlug } as CompanyRecord);
  const tenants = [
    { label: "etsy", atsSlug: "etsy/wd5/Etsy_Careers" },
    { label: "turo", atsSlug: "turo/wd12/Turo_careers" },
  ];

  for (const { label, atsSlug } of tenants) {
    try {
      const raw = await workdayAdapter.fetchPostings(co(atsSlug));
      let failures = 0;
      let withDesc = 0;
      let withPosted = 0;
      for (const r of raw) {
        try {
          const d = canonicalJobPostingDraftSchema.parse(workdayAdapter.normalize(r, co(atsSlug)));
          if (d.descriptionHtml.length > 0) withDesc += 1;
          if (d.postedAt) withPosted += 1;
        } catch {
          failures += 1;
        }
      }
      record(
        `${label}: fetched ${raw.length} (paginated), 0 Zod failures, ${withDesc} w/ description`,
        raw.length > 20 && failures === 0 && withDesc >= 1 && withPosted >= 1,
        `postings=${raw.length} failures=${failures} desc=${withDesc} postedAt=${withPosted}`,
      );
    } catch (error) {
      record(`${label}: live fetch + normalize`, false, String(error).slice(0, 160));
    }
  }

  // description backfill stable across two simulated cycles (newest-N detailed each cycle)
  try {
    const c1 = await workdayAdapter.fetchPostings(co("turo/wd12/Turo_careers"));
    const c2 = await workdayAdapter.fetchPostings(co("turo/wd12/Turo_careers"));
    const desc = (rows: unknown[]) =>
      rows.filter((r) => (workdayAdapter.normalize(r, co("turo/wd12/Turo_careers")).descriptionHtml ?? "").length > 0).length;
    const d1 = desc(c1);
    const d2 = desc(c2);
    record(
      "description backfill: newest postings carry descriptions on both cycles",
      d1 >= 1 && d2 >= 1,
      `cycle1=${d1} cycle2=${d2} descriptions`,
    );
  } catch (error) {
    record("description backfill across cycles", false, String(error).slice(0, 120));
  }

  // resolver
  const detect = await resolveAts({
    name: "Etsy",
    careersUrl: "https://etsy.wd5.myworkdayjobs.com/en-US/Etsy_Careers",
  });
  record(
    "resolver: myworkdayjobs URL → workday tenant/wd/site",
    detect?.atsType === "workday" && detect?.atsSlug === "etsy/wd5/Etsy_Careers",
    `${detect?.atsType}:${detect?.atsSlug} (${detect?.method})`,
  );

  const failed = results.filter((r) => !r.pass);
  console.log("");
  console.log(
    failed.length === 0
      ? `SMOKE V2-6: PASS (${results.length}/${results.length})`
      : `SMOKE V2-6: FAIL (${results.length - failed.length}/${results.length} passed)`,
  );
  if (failed.length > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
