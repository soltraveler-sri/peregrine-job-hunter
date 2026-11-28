import { WebClient } from "@slack/web-api";
import { requireEnv } from "@/env";
import type { SlackMessage } from "./blocks";

/**
 * Thin, injectable wrapper over the Slack Web API: the bot-token alternative to
 * the incoming webhook, used when a bot token and an alert channel are both
 * configured. Expressed through the narrow `SlackPoster` interface so tests
 * inject a fake with zero network.
 */

export interface PostMessageArgs {
  channel: string;
  message: SlackMessage;
}

export interface PostMessageResult {
  ok: boolean;
  ts?: string;
  channel?: string;
  status: number;
  error?: string;
}

/** The narrow surface senders depend on — real impl below, faked in tests. */
export interface SlackPoster {
  postMessage(args: PostMessageArgs): Promise<PostMessageResult>;
}

let cachedClient: WebClient | null = null;

/** Bot-token WebClient (lazy; requireEnv fails loudly if the token is absent). */
export function getSlackWebClient(): WebClient {
  if (!cachedClient) cachedClient = new WebClient(requireEnv("SLACK_BOT_TOKEN"));
  return cachedClient;
}

/** Test seam: reset the memoized client after mutating env. */
export function resetSlackClientForTests(): void {
  cachedClient = null;
}

function errText(error: unknown): string {
  if (error && typeof error === "object" && "data" in error) {
    const data = (error as { data?: { error?: string } }).data;
    if (data?.error) return data.error;
  }
  return error instanceof Error ? error.message : String(error);
}

/** The production SlackPoster, backed by the bot-token WebClient. */
export function liveSlackPoster(client: WebClient = getSlackWebClient()): SlackPoster {
  return {
    async postMessage({ channel, message }) {
      try {
        const res = (await client.chat.postMessage({
          channel,
          text: message.text,
          blocks: message.blocks,
          unfurl_links: false,
          unfurl_media: false,
        } as Parameters<typeof client.chat.postMessage>[0])) as {
          ok?: boolean;
          ts?: string;
          channel?: string;
          error?: string;
        };
        return {
          ok: Boolean(res.ok),
          ts: res.ts,
          channel: res.channel,
          status: 200,
          error: res.ok ? undefined : res.error,
        };
      } catch (error) {
        return { ok: false, status: 0, error: errText(error) };
      }
    },
  };
}
