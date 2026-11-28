import packageJson from "../../package.json";

/**
 * Shared fetch helpers for adapters (docs/history/DESIGN.md §2.7 politeness):
 * descriptive User-Agent, 10s timeout, no retries (retry policy belongs to
 * the orchestrator, PR-3).
 */

export const USER_AGENT = `${packageJson.name}/${packageJson.version}`;

export const FETCH_TIMEOUT_MS = 10_000;

export class AdapterHttpError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly url?: string,
  ) {
    super(message);
    this.name = "AdapterHttpError";
  }
}

/**
 * Thrown by a heavy adapter when the poll's wall-clock budget is exhausted
 * mid-fetch, so it yields the function before the 300s hard kill instead of
 * running unbounded. Distinct from a real board failure: the orchestrator
 * treats it as a no-fault soft-skip (no failure counter, no closed-job
 * detection on a partial list) and lets the company be re-polled next tick.
 */
export class PollBudgetExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PollBudgetExceededError";
  }
}

export async function fetchJson(url: string): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      redirect: "follow",
    });
  } catch (error) {
    throw new AdapterHttpError(
      `fetch failed: ${error instanceof Error ? error.message : String(error)}`,
      undefined,
      url,
    );
  }
  if (!response.ok) {
    throw new AdapterHttpError(`HTTP ${response.status}`, response.status, url);
  }
  try {
    return await response.json();
  } catch {
    throw new AdapterHttpError("response was not valid JSON", response.status, url);
  }
}

/**
 * POST a JSON body and parse a JSON response — same politeness envelope as
 * fetchJson (UA, 10s timeout, no retries). Used by adapters whose live data
 * is only reachable through a JSON-RPC/GraphQL endpoint (e.g. Ashby's hosted
 * job board, when the org has not enabled the public posting API).
 */
export async function postJson(url: string, body: unknown): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      redirect: "follow",
    });
  } catch (error) {
    throw new AdapterHttpError(
      `fetch failed: ${error instanceof Error ? error.message : String(error)}`,
      undefined,
      url,
    );
  }
  if (!response.ok) {
    throw new AdapterHttpError(`HTTP ${response.status}`, response.status, url);
  }
  try {
    return await response.json();
  } catch {
    throw new AdapterHttpError("response was not valid JSON", response.status, url);
  }
}

export async function fetchText(url: string): Promise<string> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { "User-Agent": USER_AGENT, Accept: "text/html,*/*" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      redirect: "follow",
    });
  } catch (error) {
    throw new AdapterHttpError(
      `fetch failed: ${error instanceof Error ? error.message : String(error)}`,
      undefined,
      url,
    );
  }
  if (!response.ok) {
    throw new AdapterHttpError(`HTTP ${response.status}`, response.status, url);
  }
  return response.text();
}

/** Decode the HTML entities Greenhouse uses to escape job content. */
export function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&"); // last, so double-escaped entities resolve once
}
