import { NextResponse, type NextRequest } from "next/server";

/**
 * Cookie gate for the dashboard surfaces (DESIGN.md §10). The session token
 * is verified for real in src/lib/dashboard-auth.ts (and re-checked in the
 * dashboard layout — this edge check is the fast path that preserves deep
 * links via ?next=). /api/* keeps its own CRON_SECRET auth.
 */

const SESSION_COOKIE = "peregrine_session";

export function proxy(request: NextRequest) {
  const hasSession = Boolean(request.cookies.get(SESSION_COOKIE)?.value);
  if (hasSession) return NextResponse.next();

  const loginUrl = new URL("/login", request.url);
  const next = request.nextUrl.pathname + request.nextUrl.search;
  if (next !== "/") loginUrl.searchParams.set("next", next);
  return NextResponse.redirect(loginUrl);
}

export const config = {
  matcher: [
    "/intercepts/:path*",
    "/watchlist/:path*",
    "/letters/:path*",
    "/settings/:path*",
    "/ops/:path*",
    "/jobs/:path*",
  ],
};
