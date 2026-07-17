import { WebClient } from "@slack/web-api";
import { requireEnv } from "@/env";
import type { SlackMessage } from "./blocks";

/**
 * Thin, injectable wrapper over the Slack Web API (V5 §5). The interactive
 * cover-letter flow needs three operations the incoming webhook cannot do:
 * post a message and capture its ts (to thread under), post a threaded reply,
 * and upload the letter as a file. Everything is expressed through the narrow
 * `SlackPoster` interface so handlers/tests inject a fake with zero network.
 */

export interface PostMessageArgs {
  channel: string;
  message: SlackMessage;
  /** Thread to reply under; omitted for a top-level alert. */
  threadTs?: string;
}

export interface PostMessageResult {
  ok: boolean;
  ts?: string;
  channel?: string;
  status: number;
  error?: string;
}

export interface UploadFileArgs {
  channel: string;
  threadTs?: string;
  filename: string;
  /** Markdown/text file contents. */
  content: string;
  title?: string;
  initialComment?: string;
}

export interface UploadFileResult {
  ok: boolean;
  error?: string;
}

/** The narrow surface handlers depend on — real impl below, faked in tests. */
export interface SlackPoster {
  postMessage(args: PostMessageArgs): Promise<PostMessageResult>;
  uploadFile(args: UploadFileArgs): Promise<UploadFileResult>;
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
    async postMessage({ channel, message, threadTs }) {
      try {
        const res = (await client.chat.postMessage({
          channel,
          text: message.text,
          blocks: message.blocks,
          ...(threadTs ? { thread_ts: threadTs } : {}),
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

    async uploadFile({ channel, threadTs, filename, content, title, initialComment }) {
      try {
        const res = (await client.files.uploadV2({
          channel_id: channel,
          ...(threadTs ? { thread_ts: threadTs } : {}),
          filename,
          content,
          ...(title ? { title } : {}),
          ...(initialComment ? { initial_comment: initialComment } : {}),
        } as Parameters<typeof client.files.uploadV2>[0])) as {
          ok?: boolean;
          error?: string;
        };
        return { ok: Boolean(res.ok), error: res.ok ? undefined : res.error };
      } catch (error) {
        return { ok: false, error: errText(error) };
      }
    },
  };
}
