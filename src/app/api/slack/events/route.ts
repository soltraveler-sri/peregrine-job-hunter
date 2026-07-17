import { NextResponse, after } from "next/server";
import { getEnv } from "@/env";
import { getSlackCoverLetterEnabled } from "@/core/settings";
import { verifySlackRequest } from "@/notify/slack-verify";
import { handleEventCallback, type SlackEventEnvelope } from "@/core/slack-letters";

/**
 * Slack Events API endpoint (V5 §5.4). Verifies the signature on the RAW body
 * BEFORE parsing (bad/stale → 401). Answers the initial `url_verification`
 * challenge synchronously; for a thread `message` event it acks within 3s and
 * runs the shared turn in `after()` (dedup + self-loop guard live in
 * handleEventCallback). maxDuration covers the LLM draft.
 */

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function POST(request: Request): Promise<Response> {
  const rawBody = await request.text();

  const verified = verifySlackRequest(request.headers, rawBody);
  if (!verified.ok) return new Response("invalid signature", { status: 401 });

  let body: SlackEventEnvelope;
  try {
    body = JSON.parse(rawBody) as SlackEventEnvelope;
  } catch {
    return new Response("invalid body", { status: 400 });
  }

  // Events API URL handshake — echo the challenge (signature already verified).
  if (body.type === "url_verification") {
    return NextResponse.json({ challenge: body.challenge ?? "" });
  }

  after(async () => {
    if (!getEnv().SLACK_BOT_TOKEN) return;
    if (!(await getSlackCoverLetterEnabled())) return;
    try {
      await handleEventCallback(body);
    } catch (error) {
      console.error(
        JSON.stringify({
          at: "slackEvent",
          error: error instanceof Error ? error.message.slice(0, 200) : String(error),
        }),
      );
    }
  });

  return new Response(null, { status: 200 });
}
