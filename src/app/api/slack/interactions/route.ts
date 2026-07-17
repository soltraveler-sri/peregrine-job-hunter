import { after } from "next/server";
import { getEnv } from "@/env";
import { getSlackCoverLetterEnabled } from "@/core/settings";
import { verifySlackRequest } from "@/notify/slack-verify";
import { handleInteraction, type SlackInteractionPayload } from "@/core/slack-letters";

/**
 * Slack interactivity endpoint (V5 §5.4). Verifies the signature on the RAW
 * body BEFORE parsing (bad/stale → 401), acks within 3s, then does the model
 * work in `after()` (the 3s-ack constraint, §5.5). maxDuration is raised to
 * cover the LLM draft that a "Cover letter" click or "Regenerate" triggers.
 */

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function POST(request: Request): Promise<Response> {
  const rawBody = await request.text();

  const verified = verifySlackRequest(request.headers, rawBody);
  if (!verified.ok) return new Response("invalid signature", { status: 401 });

  // Slack sends interactivity as form-encoded `payload=<json>`.
  let payload: SlackInteractionPayload;
  try {
    const encoded = new URLSearchParams(rawBody).get("payload");
    if (!encoded) return new Response("missing payload", { status: 400 });
    payload = JSON.parse(encoded) as SlackInteractionPayload;
  } catch {
    return new Response("invalid payload", { status: 400 });
  }

  // Do the interactive work after the ack. Guard on config here (not before the
  // ack) so Slack always gets its fast 200.
  after(async () => {
    if (!getEnv().SLACK_BOT_TOKEN) return; // bot path required for any reply
    if (!(await getSlackCoverLetterEnabled())) return; // feature toggled off
    try {
      await handleInteraction(payload);
    } catch (error) {
      console.error(
        JSON.stringify({
          at: "slackInteraction",
          error: error instanceof Error ? error.message.slice(0, 200) : String(error),
        }),
      );
    }
  });

  return new Response(null, { status: 200 });
}
