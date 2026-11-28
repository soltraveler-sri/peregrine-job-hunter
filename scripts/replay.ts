import { config } from "dotenv";
config({ path: [".env.local", ".env"] });

/**
 * Replay (docs/history/DESIGN.md §15): re-run adapter normalization + core rules +
 * rules filter over stored raw payloads — no refetching. Reports what would
 * change. Use after editing the filter policy or normalization rules.
 *
 *   npm run replay              # all open jobs
 *   npm run replay -- --company "Stripe"
 *   npm run replay -- --apply   # persist the new outcomes
 */

async function main() {
  const { and, eq, isNull } = await import("drizzle-orm");
  const { getDb } = await import("@/db/client");
  const { companies, jobs } = await import("@/db/schema");
  const { getAdapter } = await import("@/adapters/index");
  const { canonicalJobPostingDraftSchema } = await import("@/core/types");
  const { applyRules } = await import("@/core/normalize");
  const { applyFilter } = await import("@/core/filter");
  const { getFilterPolicy } = await import("@/core/settings");

  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const companyFlag = args.indexOf("--company");
  const companyName = companyFlag >= 0 ? args[companyFlag + 1] : null;

  const db = getDb();
  const policy = await getFilterPolicy();

  const companyRows = companyName
    ? await db.select().from(companies).where(eq(companies.name, companyName))
    : await db.select().from(companies);
  if (companyRows.length === 0) {
    console.error(`no companies matched${companyName ? ` "${companyName}"` : ""}`);
    process.exit(1);
  }
  const companyById = new Map(companyRows.map((c) => [c.id, c]));

  let total = 0;
  let normalizationChanged = 0;
  let filterChanged = 0;
  let unreplayable = 0;

  for (const company of companyRows) {
    const rows = await db
      .select()
      .from(jobs)
      .where(and(eq(jobs.companyId, company.id), isNull(jobs.closedAt)));

    for (const job of rows) {
      total += 1;
      const adapter = getAdapter(job.source);
      if (!adapter) {
        unreplayable += 1;
        continue;
      }
      let draft;
      try {
        draft = canonicalJobPostingDraftSchema.parse(
          adapter.normalize(job.raw, companyById.get(job.companyId)!),
        );
      } catch (error) {
        unreplayable += 1;
        console.log(
          `UNREPLAYABLE ${company.name} :: ${job.title.slice(0, 40)} — ${error instanceof Error ? error.message.slice(0, 120) : error}`,
        );
        continue;
      }

      // Rules only — replay never spends classifier calls; jobs the rules
      // can't settle are reported as such.
      const rules = applyRules(draft, policy);
      const filter = applyFilter(
        {
          title: draft.title,
          employmentType: draft.employmentType,
          locationEligibility: rules.locationEligibility,
        },
        policy,
      );

      const normChanged =
        rules.workplaceType !== job.workplaceType ||
        rules.locationEligibility !== job.locationEligibility;
      const filtChanged = filter.outcome !== job.filterOutcome;

      if (normChanged || filtChanged) {
        if (normChanged) normalizationChanged += 1;
        if (filtChanged) filterChanged += 1;
        console.log(
          [
            "CHANGE",
            company.name.padEnd(12),
            job.title.slice(0, 38).padEnd(40),
            `wp ${job.workplaceType}→${rules.workplaceType}`,
            `elig ${job.locationEligibility}→${rules.locationEligibility}`,
            `filter ${job.filterOutcome ?? "∅"}→${filter.outcome}`,
            rules.conclusive ? "" : "(rules inconclusive — classifier would refine)",
          ].join(" | "),
        );
        if (apply && rules.conclusive) {
          await db
            .update(jobs)
            .set({
              workplaceType: rules.workplaceType,
              locationEligibility: rules.locationEligibility,
              normalizationMethod: "rules",
              normalizationConfidence: rules.confidence,
              normalizationRule: rules.rule,
              filterOutcome: filter.outcome,
              filterFlags: filter.flags,
            })
            .where(eq(jobs.id, job.id));
        }
      }
    }
  }

  console.log("");
  console.log(
    `replayed ${total} open jobs across ${companyRows.length} companies — ` +
      `${normalizationChanged} normalization changes, ${filterChanged} filter changes, ` +
      `${unreplayable} unreplayable${apply ? " (conclusive changes applied)" : " (dry run; --apply to persist)"}`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
