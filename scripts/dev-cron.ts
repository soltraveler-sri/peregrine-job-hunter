import { config } from "dotenv";
config({ path: [".env.local", ".env"], quiet: true });

/**
 * The local scheduler: the same ticks as the Vercel Cron schedules in
 * vercel.json, sent to a dashboard running on this machine. `npm run local`
 * starts it next to `next start`; on its own it pairs with `npm run dev`
 * (`npm run dev` in one terminal, `npm run dev:cron` in another).
 *
 *   /api/poll       every 10 minutes
 *   /api/digest     twice hourly (:05 and :35)
 *   /api/heartbeat  daily at 03:00 UTC
 *
 * The poll schedule (business hours and weekends, set on the Settings page)
 * still applies server-side; this only provides the ticks. Requires
 * CRON_SECRET in .env.local (the endpoints demand the bearer header).
 * DEV_CRON_BASE_URL overrides the target (default http://localhost:3000).
 */

const BASE_URL = process.env.DEV_CRON_BASE_URL ?? "http://localhost:3000";
const secret = process.env.CRON_SECRET;
if (!secret) {
  console.error("dev-cron: CRON_SECRET is not set in .env.local — the cron endpoints require it.");
  process.exit(1);
}

async function hit(path: string): Promise<void> {
  const startedAt = Date.now();
  try {
    const response = await fetch(`${BASE_URL}${path}`, {
      headers: { Authorization: `Bearer ${secret}` },
    });
    const body = (await response.text()).slice(0, 300);
    console.log(
      `[dev-cron] ${new Date().toISOString()} ${path} → ${response.status} (${Date.now() - startedAt}ms) ${body}`,
    );
  } catch (error) {
    console.error(
      `[dev-cron] ${path} failed: ${error instanceof Error ? error.message : String(error)} — is \`npm run dev\` running on ${BASE_URL}?`,
    );
  }
}

let lastHeartbeatDay = "";
function tick(): void {
  const now = new Date();
  const minute = now.getUTCMinutes();
  if (minute % 10 === 0) void hit("/api/poll");
  if (minute === 5 || minute === 35) void hit("/api/digest");
  const day = now.toISOString().slice(0, 10);
  if (now.getUTCHours() === 3 && lastHeartbeatDay !== day) {
    lastHeartbeatDay = day;
    void hit("/api/heartbeat");
  }
}

console.log(`[dev-cron] scheduling against ${BASE_URL} (poll */10m, digest :05/:35, heartbeat 03:00 UTC)`);
void hit("/api/poll"); // immediate first tick so a fresh clone sees activity
setInterval(tick, 60_000);
