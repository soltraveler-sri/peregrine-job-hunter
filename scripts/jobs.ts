import { config } from "dotenv";
config({ path: [".env.local", ".env"], quiet: true });

/**
 * Read and triage jobs from the terminal (or a coding agent).
 *
 *   npm run jobs -- list [--since 2d|last-review] [--min-score 6] [--route instant,digest]
 *                        [--status new,alerted] [--track <id>] [--company acme] [--text words]
 *                        [--all] [--limit 25] [--json]
 *   npm run jobs -- show <id> [--full] [--json]
 *   npm run jobs -- status <id> applied|dismissed|archived|new|saved|interviewing|offer|rejected|untrack
 *   npm run jobs -- stats [--since 7d] [--json]
 *   npm run jobs -- reviewed                      # remember now as the last review
 *   npm run jobs -- rescore [--since 3d] [--limit 10] [--min-score 4] [--ids a,b] [--yes]
 *
 * <id> is a job uuid or its first 6+ characters. `list` shows scored jobs
 * unless --all. `rescore` makes model calls (one per job, two for a job that
 * reaches the instant bar) and only prints its plan without --yes.
 */

import { hasFlag, intOption, parseArgs, parseDuration, stringOption } from "@/cli/args";
import { formatJobList, parseJobIdArg, parseListFilters, parseStatusTarget, stripControlChars } from "@/cli/jobs";

const USAGE = "usage: npm run jobs -- list|show|status|stats|reviewed|rescore ... (see scripts/jobs.ts)";

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2), ["json", "all", "full", "yes"]);
  const [command, ...rest] = args.positionals;
  const json = hasFlag(args, "json");
  const now = new Date();
  if (!command || !["list", "show", "status", "stats", "reviewed", "rescore"].includes(command)) {
    console.error(USAGE);
    return 2;
  }
  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL is not set. Run `npm run doctor`.");
    return 1;
  }
  const db = await import("@/cli/jobs-db");

  if (command === "list") {
    const filters = parseListFilters(args, now);
    const { since, note } = await db.resolveSince(filters, now);
    const rows = await db.listJobs(filters, since);
    if (json) console.log(JSON.stringify({ since: since.toISOString(), note, count: rows.length, jobs: rows }, null, 2));
    else console.log(`${note ? `(${note})\n` : ""}${formatJobList(rows, since)}`);
    return 0;
  }

  if (command === "show") {
    const id = await db.resolveJobId(parseJobIdArg(rest[0]));
    const job = await db.showJob(id, { fullDescription: hasFlag(args, "full") });
    if (!job) {
      console.error(`job ${id} not found`);
      return 1;
    }
    if (json) {
      console.log(JSON.stringify(job, null, 2));
    } else {
      console.log(stripControlChars(
        [
          `${job.title} — ${job.company.name}`,
          `id ${job.id}`,
          `score ${job.score ?? "-"}${job.modelScore !== null && job.modelScore !== job.score ? ` (model said ${job.modelScore})` : ""}, track ${job.track ?? "-"}, route ${job.route ?? "-"}, status ${job.status}${job.trackStatus ? `, funnel ${job.trackStatus}` : ""}`,
          `${job.workplaceType}, ${job.employmentType}, ${job.locations.join("; ") || "no location"}${job.pay ? `, ${job.pay}` : ""}`,
          `posted ${job.postedAt ?? "unknown"}, first seen ${job.firstSeenAt}${job.closedAt ? `, CLOSED ${job.closedAt}` : ""}`,
          `apply: ${job.applyUrl}`,
          "",
          job.rationale ? `Why:\n${job.rationale}` : `Not scored (filter: ${job.filterOutcome ?? "pending"}).`,
          job.flags.length ? `Flags: ${job.flags.join(", ")}` : "",
          "",
          job.description,
        ]
          .filter((line, index, lines) => line !== "" || lines[index - 1] !== "")
          .join("\n"),
      ));
    }
    return 0;
  }

  if (command === "status") {
    const id = await db.resolveJobId(parseJobIdArg(rest[0]));
    const result = await db.setStatus(id, parseStatusTarget(rest[1]));
    console.log(json ? JSON.stringify(result) : `${id}: ${"status" in result ? `status ${result.previous} -> ${result.status}` : `funnel ${result.previous ?? "none"} -> ${result.trackStatus ?? "none"}`}`);
    return 0;
  }

  if (command === "stats") {
    const since = new Date(now.getTime() - parseDuration(stringOption(args, "since") ?? "7d"));
    const stats = await db.jobStats(since);
    if (json) {
      console.log(JSON.stringify(stats, null, 2));
    } else {
      console.log(`Since ${stats.since}`);
      console.log(`Filter outcomes: ${Object.entries(stats.filterOutcomes).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}`);
      console.log(`Routes (passed jobs): ${Object.entries(stats.routes).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}`);
      console.log(`Scores: ${Object.entries(stats.scores).map(([k, v]) => `${k}: ${v}`).join(", ") || "none"}`);
      if (stats.topRejectedTitles.length) {
        console.log("Most frequent titles the title filter rejected:");
        for (const row of stats.topRejectedTitles) console.log(`  ${String(row.count).padStart(4)}  ${row.title}`);
      }
    }
    return 0;
  }

  if (command === "reviewed") {
    await db.markReviewed(now);
    console.log(`last review recorded at ${now.toISOString()}`);
    return 0;
  }

  // rescore
  const since = new Date(now.getTime() - parseDuration(stringOption(args, "since") ?? "3d"));
  const limit = intOption(args, "limit", { min: 1, max: 50 }) ?? 10;
  const idsRaw = stringOption(args, "ids");
  const ids = idsRaw ? await Promise.all(idsRaw.split(",").map((raw) => db.resolveJobId(parseJobIdArg(raw)))) : undefined;
  const candidates = await db.rescoreCandidates({ since, limit, ids, minScore: intOption(args, "min-score", { min: 1, max: 10 }) });
  if (!hasFlag(args, "yes")) {
    const plan = {
      jobs: candidates.length,
      modelCalls: `${candidates.length} (up to ${candidates.length * 2} if jobs reach the instant bar and the second reading is on)`,
      candidates,
    };
    if (json) console.log(JSON.stringify(plan, null, 2));
    else {
      for (const c of candidates) console.log(`${String(c.score ?? "-").padStart(2)}  ${c.id.slice(0, 8)}  ${c.title} — ${c.company}`);
      console.log(`\nWould re-score ${candidates.length} job(s): ${plan.modelCalls} model calls. Re-run with --yes to do it.`);
    }
    return 0;
  }
  const results: unknown[] = [];
  const outcome = await db.rescore(candidates, (line) => {
    results.push(line);
    if (!json) console.log(`${String(line.before ?? "-").padStart(2)} -> ${String(line.after ?? "-").padStart(2)}  ${line.id.slice(0, 8)}  ${line.title}  (${line.route ?? "-"})`);
  });
  if (json) console.log(JSON.stringify({ ...outcome, results }, null, 2));
  else console.log(`\nRe-scored ${outcome.rescored} of ${candidates.length}.${outcome.stoppedEarly ? ` Stopped early: ${outcome.stoppedEarly}.` : ""}`);
  return outcome.stoppedEarly ? 1 : 0;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
