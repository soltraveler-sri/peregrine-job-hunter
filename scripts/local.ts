import { config } from "dotenv";
config({ path: [".env.local", ".env"], quiet: true });

/**
 * Run Peregrine on this machine: build if needed, then start the dashboard
 * (`next start`) and the scheduler (scripts/dev-cron.ts) as one supervised
 * process.
 *
 *   npm run local                 # http://localhost:3000
 *   PORT=3100 npm run local
 *   npm run local -- --rebuild    # force a fresh production build
 *
 * The dashboard binds to 127.0.0.1 (set HOST=0.0.0.0 to expose it on the
 * network). If either child exits, the other is stopped and this process
 * exits non-zero, so a service manager (launchd, systemd) restarts the pair.
 * SIGINT and SIGTERM are forwarded to both children.
 *
 * Children are started with this same Node binary and the repo's own
 * next/tsx entry points, so no PATH lookup is needed for them. The `claude`
 * CLI the scorer spawns is found on PATH or through CLAUDE_BIN.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { decideBuild } from "@/cli/local-runner";
import { localPort } from "@/cli/service";

const cwd = process.cwd();
const node = process.execPath;
const NEXT_BIN = join(cwd, "node_modules", "next", "dist", "bin", "next");
const TSX_CLI = join(cwd, "node_modules", "tsx", "dist", "cli.mjs");
const port = localPort();
const host = process.env.HOST ?? "127.0.0.1";

function log(message: string): void {
  console.log(`[local] ${new Date().toISOString()} ${message}`);
}

function fail(message: string): never {
  console.error(`[local] ${message}`);
  process.exit(1);
}

if (!process.env.DATABASE_URL) fail("DATABASE_URL is not set in .env.local. Run `npm run doctor`.");
if (!process.env.CRON_SECRET) fail("CRON_SECRET is not set in .env.local; the scheduler needs it. Run `npm run doctor`.");

const decision = decideBuild(cwd, process.argv.includes("--rebuild"));
if (decision.build) {
  log(`building (${decision.reason}); this takes a minute or two`);
  // The same build as `npm run build`.
  const build = spawnSync(node, [NEXT_BIN, "build", "--webpack"], { cwd, stdio: "inherit", env: process.env });
  if (build.status !== 0) fail("the build failed; see the output above");
} else {
  log(decision.reason);
}

const childEnv: NodeJS.ProcessEnv = {
  ...process.env,
  PORT: String(port),
  // Slack links point at this dashboard unless APP_BASE_URL says otherwise.
  // `||`, not `??`: .env.example ships an empty `APP_BASE_URL=`, which means unset.
  APP_BASE_URL: process.env.APP_BASE_URL?.trim() || `http://localhost:${port}`,
};

const children: ChildProcess[] = [];
let stopping = false;

function stopAll(signal: NodeJS.Signals, exitCode: number): void {
  if (stopping) return;
  stopping = true;
  for (const child of children) if (child.exitCode === null) child.kill(signal);
  const deadline = setTimeout(() => {
    for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
    process.exit(exitCode);
  }, 10_000);
  deadline.unref();
  const waitAll = () => {
    if (children.every((child) => child.exitCode !== null || child.signalCode !== null)) process.exit(exitCode);
    else setTimeout(waitAll, 200).unref();
  };
  waitAll();
}

function start(name: string, args: string[], env: NodeJS.ProcessEnv): ChildProcess {
  const child = spawn(node, args, { cwd, env, stdio: "inherit" });
  children.push(child);
  child.on("exit", (code, signal) => {
    if (stopping) return;
    log(`${name} exited (${signal ?? `code ${code}`}); stopping`);
    stopAll("SIGTERM", 1);
  });
  return child;
}

process.on("SIGINT", () => stopAll("SIGINT", 0));
process.on("SIGTERM", () => stopAll("SIGTERM", 0));

async function waitForServer(): Promise<boolean> {
  const url = `http://127.0.0.1:${port}/api/health`;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (stopping) return false;
    try {
      await fetch(url, { signal: AbortSignal.timeout(2_000) });
      return true;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  return false;
}

async function main(): Promise<void> {
  log(`starting the dashboard on http://localhost:${port}`);
  start("dashboard", [NEXT_BIN, "start", "-p", String(port), "-H", host], childEnv);
  if (!(await waitForServer())) {
    if (!stopping) {
      log("the dashboard did not answer within 60 s; stopping");
      stopAll("SIGTERM", 1);
    }
    return;
  }
  log("dashboard up; starting the scheduler");
  start("scheduler", [TSX_CLI, join(cwd, "scripts", "dev-cron.ts")], {
    ...childEnv,
    DEV_CRON_BASE_URL: `http://127.0.0.1:${port}`,
  });
  log(`running. Open http://localhost:${port}/login (password: DASHBOARD_PASSWORD in .env.local)`);
}

void main();
