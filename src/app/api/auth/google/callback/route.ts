import { NextResponse } from "next/server";
import { SESSION_COOKIE, sessionToken } from "@/lib/dashboard-auth";
import {
  allowedEmails,
  exchangeCodeForEmail,
  googleOauthConfigured,
  OAUTH_STATE_COOKIE,
} from "@/lib/google-oauth";

/**
 * Google OAuth callback: verify the CSRF state, exchange the code, check
 * the verified email against the allowlist, and mint the same dashboard
 * session the password gate uses.
 */
export const dynamic = "force-dynamic";

function loginRedirect(request: Request, error: string): NextResponse {
  const response = NextResponse.redirect(new URL(`/login?error=${error}`, request.url));
  response.cookies.delete(OAUTH_STATE_COOKIE);
  return response;
}

export async function GET(request: Request) {
  if (!googleOauthConfigured()) return loginRedirect(request, "oauth_unconfigured");

  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const stateCookie = request.headers.get("cookie")?.match(
    new RegExp(`${OAUTH_STATE_COOKIE}=([^;]+)`),
  )?.[1];

  if (!code || !state || !stateCookie) return loginRedirect(request, "oauth_failed");
  const [expectedState, next = "/intercepts"] = decodeURIComponent(stateCookie).split("|");
  if (state !== expectedState) return loginRedirect(request, "oauth_state_mismatch");

  const identity = await exchangeCodeForEmail({ code, origin: url.origin });
  if (!identity || !identity.verified) return loginRedirect(request, "oauth_failed");
  if (!allowedEmails().has(identity.email)) {
    console.warn(`google oauth: ${identity.email} not in allowlist`);
    return loginRedirect(request, "oauth_not_allowed");
  }

  const safeNext = next.startsWith("/") && !next.startsWith("//") ? next : "/intercepts";
  const response = NextResponse.redirect(new URL(safeNext, request.url));
  response.cookies.delete(OAUTH_STATE_COOKIE);
  response.cookies.set(SESSION_COOKIE, sessionToken(), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 24 * 30,
  });
  return response;
}
