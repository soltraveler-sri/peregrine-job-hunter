import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Build freshness for `npm run local`: rebuild when there is no production
 * build, or when any source the build depends on is newer than it.
 */

export const BUILD_INPUTS = ["src", "public", "next.config.ts", "package-lock.json", "tsconfig.json", "postcss.config.mjs"] as const;

/** Newest modification time (ms) under a file or directory; 0 when absent. */
export function newestMtime(path: string, statImpl = statSync, readdirImpl = readdirSync): number {
  if (!existsSync(path)) return 0;
  const stat = statImpl(path);
  if (!stat.isDirectory()) return stat.mtimeMs;
  let newest = stat.mtimeMs;
  for (const entry of readdirImpl(path)) {
    newest = Math.max(newest, newestMtime(join(path, String(entry)), statImpl, readdirImpl));
  }
  return newest;
}

export interface BuildDecision {
  build: boolean;
  reason: string;
}

export function buildDecision(input: { buildIdMtime: number | null; newestSourceMtime: number; force: boolean }): BuildDecision {
  if (input.force) return { build: true, reason: "--rebuild" };
  if (input.buildIdMtime === null) return { build: true, reason: "no production build yet" };
  if (input.newestSourceMtime > input.buildIdMtime) return { build: true, reason: "sources changed since the last build" };
  return { build: false, reason: "the production build is current" };
}

export function decideBuild(cwd: string, force: boolean): BuildDecision {
  const buildId = join(cwd, ".next", "BUILD_ID");
  const buildIdMtime = existsSync(buildId) ? statSync(buildId).mtimeMs : null;
  const newestSourceMtime = Math.max(...BUILD_INPUTS.map((input) => newestMtime(join(cwd, input))));
  return buildDecision({ buildIdMtime, newestSourceMtime, force });
}
