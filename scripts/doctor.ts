import { config } from "dotenv";
config({ path: [".env.local", ".env"], quiet: true });

/**
 * Is this install ready? Checks Node, the required settings (presence only,
 * never values), the database and migrations, the configuration in the
 * database, the `claude` CLI login, the model slots, Slack, TheirStack, the
 * last poll and the local service.
 *
 *   npm run doctor
 *   npm run doctor -- --json
 *   npm run doctor -- --slack-test    # also sends one test message to Slack
 *
 * Exits 1 when any check fails (warnings do not).
 */

import { hasFlag, parseArgs } from "@/cli/args";
import { formatDoctorReport, runDoctor } from "@/cli/doctor";
import { liveDoctorDeps } from "@/cli/doctor-live";

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2), ["json", "slack-test"]);
  const deps = await liveDoctorDeps({ slackTest: hasFlag(args, "slack-test") });
  const report = await runDoctor(deps);
  console.log(hasFlag(args, "json") ? JSON.stringify(report, null, 2) : formatDoctorReport(report));
  return report.ok ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(`doctor crashed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
