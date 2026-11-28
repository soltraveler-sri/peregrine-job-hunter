import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { USER_AGENT } from "@/adapters/http";

/**
 * Capture live board JSON as test fixtures (docs/history/DESIGN.md §15).
 *
 * Boards chosen for variety: explicit-remote, city-only, hybrid-signal, and
 * (Ashby) published compensation. Responses are committed verbatim except
 * that posting arrays are sliced to the first MAX_POSTINGS entries — full
 * boards run 2–4 MB each and the envelope + a representative slice is what
 * the tests need. The slice keeps original objects untouched.
 */

const MAX_POSTINGS = 25;

const TARGETS: Array<{ ats: "greenhouse" | "lever" | "ashby"; slug: string; note: string }> = [
  { ats: "greenhouse", slug: "stripe", note: "city-heavy locations" },
  { ats: "greenhouse", slug: "gitlab", note: "all-remote, explicit Remote locations" },
  { ats: "greenhouse", slug: "cloudflare", note: "hybrid signals, multi-office" },
  { ats: "lever", slug: "palantir", note: "city-only locations, US + intl" },
  { ats: "lever", slug: "mistral", note: "international + remote mix" },
  { ats: "lever", slug: "highspot", note: "small board, Seattle base" },
  { ats: "ashby", slug: "ramp", note: "NYC HQ, published compensation" },
  { ats: "ashby", slug: "linear", note: "remote-first" },
  { ats: "ashby", slug: "notion", note: "city locations" },
];

function endpointFor(ats: string, slug: string): string {
  switch (ats) {
    case "greenhouse":
      return `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=true`;
    case "lever":
      return `https://api.lever.co/v0/postings/${slug}?mode=json`;
    case "ashby":
      // NOTE: docs/history/DESIGN.md §5.1 lists POST for Ashby; live behavior (2026-06-11)
      // is 401 on POST, 200 on this GET variant. Live response wins.
      return `https://api.ashbyhq.com/posting-api/job-board/${slug}?includeCompensation=true`;
    default:
      throw new Error(`unknown ats ${ats}`);
  }
}

function truncate(ats: string, body: unknown): { data: unknown; total: number; kept: number } {
  if (ats === "lever" && Array.isArray(body)) {
    return {
      data: body.slice(0, MAX_POSTINGS),
      total: body.length,
      kept: Math.min(body.length, MAX_POSTINGS),
    };
  }
  if ((ats === "greenhouse" || ats === "ashby") && body && typeof body === "object") {
    const obj = body as Record<string, unknown>;
    if (Array.isArray(obj.jobs)) {
      const total = obj.jobs.length;
      return {
        data: { ...obj, jobs: obj.jobs.slice(0, MAX_POSTINGS) },
        total,
        kept: Math.min(total, MAX_POSTINGS),
      };
    }
  }
  throw new Error(`unexpected ${ats} payload shape: ${JSON.stringify(body).slice(0, 200)}`);
}

async function main() {
  let failures = 0;
  for (const { ats, slug, note } of TARGETS) {
    const url = endpointFor(ats, slug);
    try {
      const response = await fetch(url, {
        headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.json();
      const { data, total, kept } = truncate(ats, body);
      const path = join("fixtures", ats, `${slug}.json`);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(data, null, 1) + "\n");
      console.log(`ok   ${ats}/${slug} — ${kept}/${total} postings kept (${note})`);
    } catch (error) {
      failures += 1;
      console.error(`FAIL ${ats}/${slug} — ${error instanceof Error ? error.message : error}`);
    }
  }
  if (failures > 0) process.exit(1);
}

main();
