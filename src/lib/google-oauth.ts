import { randomBytes } from "node:crypto";
import { getEnv } from "@/env";

/**
 * Minimal Google OAuth 2.0 authorization-code flow — no auth library, in
 * keeping with the codebase. The flow only ACTIVATES when all three env
 * vars are present (GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET,
 * GOOGLE_ALLOWED_EMAILS); success mints the same dashboard session cookie
 * the password gate uses, restricted to the email allowlist.
 *
 * Security model: state cookie defends the callback against CSRF; tokens
 * are exchanged server-side over TLS, so the userinfo response is
 * trustworthy without local JWT verification; only `openid email` scope is
 * requested; tokens are used once and never stored.
 */

const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const USERINFO_ENDPOINT = "https://openidconnect.googleapis.com/v1/userinfo";

export const OAUTH_STATE_COOKIE = "peregrine_oauth_state";

export function googleOauthConfigured(): boolean {
  const env = getEnv();
  return Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_ALLOWED_EMAILS);
}

export function allowedEmails(): Set<string> {
  return new Set(
    (getEnv().GOOGLE_ALLOWED_EMAILS ?? "")
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  );
}

export function newState(): string {
  return randomBytes(16).toString("hex");
}

export function redirectUri(origin: string): string {
  return `${origin}/api/auth/google/callback`;
}

export function buildAuthUrl(params: { origin: string; state: string }): string {
  const url = new URL(AUTH_ENDPOINT);
  url.searchParams.set("client_id", getEnv().GOOGLE_CLIENT_ID!);
  url.searchParams.set("redirect_uri", redirectUri(params.origin));
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "openid email");
  url.searchParams.set("state", params.state);
  url.searchParams.set("prompt", "select_account");
  return url.toString();
}

export async function exchangeCodeForEmail(params: {
  code: string;
  origin: string;
}): Promise<{ email: string; verified: boolean } | null> {
  const env = getEnv();
  const tokenResponse = await fetch(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code: params.code,
      client_id: env.GOOGLE_CLIENT_ID!,
      client_secret: env.GOOGLE_CLIENT_SECRET!,
      redirect_uri: redirectUri(params.origin),
      grant_type: "authorization_code",
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!tokenResponse.ok) {
    console.error(`google token exchange failed: ${tokenResponse.status}`);
    return null;
  }
  const tokens = (await tokenResponse.json()) as { access_token?: string };
  if (!tokens.access_token) return null;

  const userinfoResponse = await fetch(USERINFO_ENDPOINT, {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!userinfoResponse.ok) return null;
  const userinfo = (await userinfoResponse.json()) as {
    email?: string;
    email_verified?: boolean;
  };
  if (!userinfo.email) return null;
  return { email: userinfo.email.toLowerCase(), verified: userinfo.email_verified === true };
}
