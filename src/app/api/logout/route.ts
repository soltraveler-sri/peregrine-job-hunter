import { NextResponse } from "next/server";
import { SESSION_COOKIE } from "@/lib/dashboard-auth";

/** Clears the dashboard session cookie (plain form POST from the shell). */
export async function POST(request: Request) {
  const response = NextResponse.redirect(new URL("/login", request.url), 303);
  response.cookies.delete(SESSION_COOKIE);
  return response;
}
