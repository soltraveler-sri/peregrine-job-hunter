import { redirect } from "next/navigation";
import { cookies } from "next/headers";
import { Wordmark } from "@/components/brand";
import { Button, Panel } from "@/components/ui";
import { passwordMatches, sessionToken, SESSION_COOKIE } from "@/lib/dashboard-auth";
import { googleOauthConfigured } from "@/lib/google-oauth";

const OAUTH_ERRORS: Record<string, string> = {
  oauth_unconfigured: "Google sign-in is not configured.",
  oauth_failed: "Google sign-in failed — try again.",
  oauth_state_mismatch: "Sign-in session expired — try again.",
  oauth_not_allowed: "That Google account is not on the operator allowlist.",
};

export const metadata = { title: "Peregrine — Access" };
export const dynamic = "force-dynamic";

async function login(formData: FormData) {
  "use server";
  const password = String(formData.get("password") ?? "");
  const next = String(formData.get("next") ?? "") || "/intercepts";
  // Only ever redirect within the app.
  const target = next.startsWith("/") && !next.startsWith("//") ? next : "/intercepts";

  if (!passwordMatches(password)) {
    redirect(`/login?error=1&next=${encodeURIComponent(target)}`);
  }

  const jar = await cookies();
  jar.set(SESSION_COOKIE, sessionToken(), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 24 * 30,
  });
  redirect(target);
}

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; next?: string }>;
}) {
  const params = await searchParams;

  return (
    <main className="flex min-h-screen flex-col items-center justify-center p-6">
      <div className="w-full max-w-sm">
        <div className="mb-7 flex flex-col items-center gap-4">
          <Wordmark size="md" />
          <span className="font-serif text-[17px] italic text-mid">
            the pilot returns
          </span>
        </div>
        <Panel label="Access" aside={<span className="tlm">single user</span>}>
          <form action={login} className="flex flex-col gap-3">
            <input type="hidden" name="next" value={params.next ?? ""} />
            <label className="tlm" htmlFor="password">
              Password
            </label>
            <input
              id="password"
              name="password"
              type="password"
              autoFocus
              autoComplete="current-password"
              className="rounded-[4px] border border-hairline-2 bg-black/40 px-3 py-2.5 font-mono text-sm text-body outline-none focus:border-[rgba(231,226,216,0.32)]"
            />
            {params.error && (
              <p className="font-mono text-xs text-bone">
                {OAUTH_ERRORS[params.error] ?? "Wrong password."}
              </p>
            )}
            <Button type="submit" variant="primary" className="mt-1 w-full py-2.5">
              Enter →
            </Button>
          </form>

          {googleOauthConfigured() && (
            <>
              <div className="my-4 flex items-center gap-3">
                <hr className="horizon flex-1" />
                <span className="tlm">or</span>
                <hr className="horizon flex-1" />
              </div>
              <Button
                href={`/api/auth/google?next=${encodeURIComponent(params.next ?? "/intercepts")}`}
                variant="ghost"
                className="w-full py-2.5"
              >
                Continue with Google
              </Button>
            </>
          )}
        </Panel>
      </div>
    </main>
  );
}
