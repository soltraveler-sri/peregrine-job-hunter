import { createHmac } from "node:crypto";
import { cookies } from "next/headers";
import { requireEnv } from "@/env";

/**
 * Minimal password cookie gate (docs/history/DESIGN.md §10, PR-6): single shared
 * DASHBOARD_PASSWORD, no auth library, no users. The cookie value is an
 * HMAC derived from the password — the password itself never leaves the
 * login form, and rotating DASHBOARD_PASSWORD invalidates every session.
 * /api/* internal routes keep CRON_SECRET and are not gated here.
 */

export const SESSION_COOKIE = "peregrine_session";

export function sessionToken(): string {
  const password = requireEnv("DASHBOARD_PASSWORD");
  return createHmac("sha256", "peregrine-dashboard-v1").update(password).digest("hex");
}

export function passwordMatches(candidate: string): boolean {
  return candidate.length > 0 && candidate === requireEnv("DASHBOARD_PASSWORD");
}

export async function isAuthed(): Promise<boolean> {
  const jar = await cookies();
  const cookie = jar.get(SESSION_COOKIE);
  return Boolean(cookie && cookie.value === sessionToken());
}

/** Call at the top of every dashboard server action. */
export async function requireDashboardAuth(): Promise<void> {
  if (!(await isAuthed())) {
    throw new Error("unauthorized — dashboard session required");
  }
}
