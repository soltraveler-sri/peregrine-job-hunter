/**
 * Store one value in .env.local without printing it.
 *
 *   npm run env:set -- SLACK_WEBHOOK_URL --clipboard     # value from the clipboard
 *   printf '%s' "$VALUE" | npm run -s env:set -- KEY     # value from stdin
 *   npm run env:set -- CRON_SECRET --generate            # 32 random bytes as hex
 *   npm run env:set -- DASHBOARD_PASSWORD --generate 16
 *
 * Prints only the key and the value's length. Creates .env.local from
 * .env.example when it does not exist yet.
 */

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs, stringOption } from "@/cli/args";
import { setEnvValue } from "@/cli/env-file";

function clipboard(): string {
  const commands: Array<[string, string[]]> =
    process.platform === "darwin"
      ? [["pbpaste", []]]
      : [
          ["wl-paste", ["--no-newline"]],
          ["xclip", ["-o", "-selection", "clipboard"]],
          ["xsel", ["--clipboard", "--output"]],
        ];
  for (const [command, args] of commands) {
    try {
      return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      // try the next one
    }
  }
  throw new Error("could not read the clipboard (no pbpaste, wl-paste, xclip or xsel); pipe the value on stdin instead");
}

async function stdin(): Promise<string> {
  if (process.stdin.isTTY) throw new Error("no value: use --clipboard, --generate, or pipe the value on stdin");
  let data = "";
  for await (const chunk of process.stdin) data += chunk;
  return data;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2), ["clipboard"]);
  const key = args.positionals[0];
  if (!key) {
    console.error("usage: npm run env:set -- KEY [--clipboard | --generate [bytes]]  (or pipe the value on stdin)");
    return 2;
  }
  let value: string;
  if (args.options.generate !== undefined) {
    const bytes = Number(stringOption(args, "generate") ?? 32);
    if (!Number.isInteger(bytes) || bytes < 8 || bytes > 128) throw new Error("--generate takes a byte count from 8 to 128");
    value = randomBytes(bytes).toString("hex");
  } else if (args.options.clipboard) {
    value = clipboard();
  } else {
    value = await stdin();
  }
  value = value.trim();
  if (!value) throw new Error("the value is empty");

  const file = ".env.local";
  // Seed from the template without copying its permissions, and tighten the
  // mode on every write: `mode` only applies when writeFileSync creates the
  // file, and an existing .env.local may have been created world-readable.
  const before = existsSync(file)
    ? readFileSync(file, "utf8")
    : existsSync(".env.example")
      ? readFileSync(".env.example", "utf8")
      : "";
  writeFileSync(file, setEnvValue(before, key, value), { mode: 0o600 });
  chmodSync(file, 0o600);
  console.log(`${key} set in ${file} (${value.length} characters; value not shown)`);
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
