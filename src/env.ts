import { z } from "zod";

/**
 * Environment access (DESIGN.md §3).
 *
 * DATABASE_URL is required everywhere — nothing works without it, so it
 * fails fast at module load. The remaining variables are consumed by
 * features that arrive in later PRs (classifier/enrichment, Slack, cron
 * auth, dashboard gate); they are validated lazily at their call sites via
 * `requireEnv` so the app can boot and report their absence through
 * /api/health instead of crashing wholesale.
 */
const envSchema = z.object({
  DATABASE_URL: z
    .string()
    .min(1, "DATABASE_URL is required (Neon Postgres connection string)")
    .refine((v) => v.startsWith("postgres://") || v.startsWith("postgresql://"), {
      message: "DATABASE_URL must be a postgres:// connection string",
    }),
  ANTHROPIC_API_KEY: z.string().min(1).optional(),
  // Required only when an LLM_*_MODEL slot is configured to an OpenAI model
  // (gpt-*); validated lazily at the call site like the Anthropic key.
  OPENAI_API_KEY: z.string().min(1).optional(),
  SLACK_WEBHOOK_URL: z.string().min(1).optional(),
  // Slack app (Phase 2, V5 §5). Both required for the interactive cover-letter
  // flow: the bot token posts alerts/threads/files, the signing secret verifies
  // inbound requests. Absent → the app degrades to the webhook alert path and
  // the Settings toggle stays disabled. Validated lazily at the call sites.
  SLACK_BOT_TOKEN: z.string().min(1).optional(),
  SLACK_SIGNING_SECRET: z.string().min(1).optional(),
  // Absolute base URL for links Slack posts back into Peregrine (e.g. the
  // /jobs/<id>/letter deep link). Falls back to the Vercel production URL, then
  // localhost, via dashboardBaseUrl(); set explicitly to override.
  APP_BASE_URL: z.string().url().optional(),
  CRON_SECRET: z.string().min(1).optional(),
  DASHBOARD_PASSWORD: z.string().min(1).optional(),
  // TheirStack feed (Layer 2). Optional everywhere: the feed degrades cleanly
  // (source shows disabled in ops, no calls, no errors) when this is absent.
  THEIRSTACK_API_KEY: z.string().min(1).optional(),
  // Google OAuth login (optional alternative to the password) — all three
  // must be set for the flow to activate.
  GOOGLE_CLIENT_ID: z.string().min(1).optional(),
  GOOGLE_CLIENT_SECRET: z.string().min(1).optional(),
  GOOGLE_ALLOWED_EMAILS: z.string().min(1).optional(),
});

export type Env = z.infer<typeof envSchema>;

let cached: Env | null = null;

/** Test-only: clear the cache after mutating process.env. */
export function resetEnvCacheForTests(): void {
  cached = null;
}

export function getEnv(): Env {
  if (cached) return cached;
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid environment:\n${issues}`);
  }
  cached = parsed.data;
  return cached;
}

/** Lazily require an optional env var at its point of use, with a clear error. */
export function requireEnv(key: keyof Env): string {
  const value = getEnv()[key];
  if (!value) {
    throw new Error(
      `Missing required environment variable ${key}. Set it in .env.local (dev) or the Vercel project settings.`,
    );
  }
  return value;
}

/** Presence flags for /api/health — never expose values. */
export function envPresence() {
  const env = getEnv();
  return {
    databaseUrl: true as const, // getEnv() would have thrown otherwise
    anthropicApiKey: Boolean(env.ANTHROPIC_API_KEY),
    slackWebhookUrl: Boolean(env.SLACK_WEBHOOK_URL),
    slackApp: Boolean(env.SLACK_BOT_TOKEN && env.SLACK_SIGNING_SECRET),
    cronSecret: Boolean(env.CRON_SECRET),
    dashboardPassword: Boolean(env.DASHBOARD_PASSWORD),
    theirstackApiKey: Boolean(env.THEIRSTACK_API_KEY),
    googleOauth: Boolean(
      env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_ALLOWED_EMAILS,
    ),
  };
}
