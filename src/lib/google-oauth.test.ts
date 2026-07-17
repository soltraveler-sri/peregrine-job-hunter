import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetEnvCacheForTests } from "@/env";
import { allowedEmails, buildAuthUrl, googleOauthConfigured, redirectUri } from "./google-oauth";

const ORIGINAL = { ...process.env };

beforeEach(() => {
  process.env.DATABASE_URL = "postgres://test";
  process.env.GOOGLE_CLIENT_ID = "client-id.apps.googleusercontent.com";
  process.env.GOOGLE_CLIENT_SECRET = "secret";
  process.env.GOOGLE_ALLOWED_EMAILS = "Operator@Example.com, second@example.com";
  resetEnvCacheForTests();
});

afterEach(() => {
  process.env = { ...ORIGINAL };
  resetEnvCacheForTests();
});

describe("google oauth helpers", () => {
  it("reports configured only when all three vars exist", () => {
    expect(googleOauthConfigured()).toBe(true);
    delete process.env.GOOGLE_ALLOWED_EMAILS;
    resetEnvCacheForTests();
    expect(googleOauthConfigured()).toBe(false);
  });

  it("builds the auth URL with redirect back to the same origin", () => {
    const url = new URL(buildAuthUrl({ origin: "https://peregrine-beta.vercel.app", state: "abc123" }));
    expect(url.origin).toBe("https://accounts.google.com");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://peregrine-beta.vercel.app/api/auth/google/callback",
    );
    expect(url.searchParams.get("state")).toBe("abc123");
    expect(url.searchParams.get("scope")).toBe("openid email");
    expect(url.searchParams.get("response_type")).toBe("code");
  });

  it("normalizes the allowlist (case, whitespace)", () => {
    const emails = allowedEmails();
    expect(emails.has("operator@example.com")).toBe(true);
    expect(emails.has("second@example.com")).toBe(true);
    expect(emails.has("intruder@example.com")).toBe(false);
  });

  it("derives the redirect URI from the request origin (localhost + prod)", () => {
    expect(redirectUri("http://localhost:3000")).toBe(
      "http://localhost:3000/api/auth/google/callback",
    );
  });
});
