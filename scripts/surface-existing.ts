import { config } from "dotenv";
config({ path: [".env.local", ".env"] });

// Maintenance op, not a live poll: neutralize Slack defensively. The pass caps
// routing to digest (never instant), so no alert should fire regardless.
delete process.env.SLACK_WEBHOOK_URL;

/**
 * Surface a newly-added/converted company's EXISTING open roles into the digest
 * (DESIGN-V2 §5.6 companion), at most 25 per company, newest first. The freshness gate grounds a company's whole
 * back-catalog on its first poll; this is the one-time, digest-only review of
 * what's already open.
 *
 *   npm run surface:existing                       # dry run (sweep all active)
 *   npm run surface:existing -- --apply            # write (all active companies)
 *   npm run surface:existing -- --company=<id>     # scope to one company
 *   npm run surface:existing -- --apply --company=<id>
 *   npm run surface:existing -- --title-mismatch            # open roles the title net rejected (14 days)
 *   npm run surface:existing -- --title-mismatch --apply
 */
async function main() {
  const argv = process.argv.slice(2);
  const apply = argv.includes("--apply");
  const companyArg = argv.find((a) => a.startsWith("--company="));
  const companyId = companyArg ? companyArg.split("=")[1] : undefined;
  // `--title-mismatch` reviews open roles the title net rejected before it
  // was widened (default 14 days, `--days=N`).
  const titleMismatch = argv.includes("--title-mismatch");
  const daysArg = argv.find((a) => a.startsWith("--days="));

  const { surfaceExistingRoles } = await import("@/core/surface-existing");
  const { getFilterPolicy } = await import("@/core/settings");
  const { createEnrichmentHook } = await import("@/llm/enrichment-hook");
  const { createClassifier } = await import("@/llm/classifier");
  const { loadReadyProfile } = await import("@/llm/profile");

  await loadReadyProfile();
  const policy = await getFilterPolicy();
  const now = new Date();

  console.log("── Surface existing roles (DESIGN-V2 §5.6 companion) ───────────");
  console.log(`mode:     ${apply ? "APPLY (writes + digest routing)" : "dry run (no writes)"}`);
  console.log(`scope:    ${companyId ? `company ${companyId}` : "all active companies"}`);

  const result = await surfaceExistingRoles({
    policy,
    enrich: await createEnrichmentHook(),
    // The dry run reads locations by the rules alone, so it makes no model call.
    classify: apply ? createClassifier().classify : undefined,
    now,
    deadlineMs: Date.now() + 10 * 60_000,
    companyId,
    dryRun: !apply,
    source: titleMismatch ? "title_mismatch" : "stale",
    sinceDays: daysArg ? Number(daysArg.split("=")[1]) : undefined,
  });

  console.log("");
  console.log(`stale candidates found:   ${result.staleCandidates}`);
  console.log(`companies touched:        ${result.companiesTouched}`);
  if (apply) {
    console.log(`→ surfaced to DIGEST:     ${result.surfacedToDigest}`);
    console.log(`→ scored below digestMin: ${result.scoredNone}`);
    console.log(`→ re-filtered out:        ${result.reclassifiedOut} (title/location, not in-criteria)`);
    console.log(`enrichments spent:        ${result.enrichmentsUsed}${result.stoppedOnCap ? " (STOPPED on cap reserve)" : ""}`);
    console.log("\n✅ Surfaced roles route to the next digest (never instant).");
  } else {
    console.log(`→ would PASS to scoring:  ${result.surfacedToDigest} (about that many scoring calls with --apply)`);
    console.log(`→ would re-filter out:    ${result.reclassifiedOut}`);
    console.log("\nDry run only, no model calls — re-run with `-- --apply` to score + route to digest.");
  }
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
