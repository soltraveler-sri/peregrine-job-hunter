import { NextResponse } from "next/server";
import {
  buildAuthUrl,
  googleOauthConfigured,
  newState,
  OAUTH_STATE_COOKIE,
} from "@/lib/google-oauth";

/** Start the Google OAuth flow: set the CSRF state cookie, redirect to Google. */
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  if (!googleOauthConfigured()) {
    return NextResponse.redirect(new URL("/login?error=oauth_unconfigured", request.url));
  }

  const url = new URL(request.url);
  const next = url.searchParams.get("next") ?? "/intercepts";
  const safeNext = next.startsWith("/") && !next.startsWith("//") ? next : "/intercepts";
  const state = newState();

  const response = NextResponse.redirect(buildAuthUrl({ origin: url.origin, state }));
  response.cookies.set(OAUTH_STATE_COOKIE, `${state}|${safeNext}`, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 600,
  });
  return response;
}
