import { NextResponse } from "next/server";
import { isAuthed } from "@/lib/dashboard-auth";
import { getConversation } from "@/core/letter-workspace";
import { runLetterTurn } from "@/core/letter-turn";

/**
 * Letter Workspace streaming chat (V5 §4.1). Mirrors /api/steer's NDJSON route
 * idiom (auth guard, ReadableStream, line-delimited JSON events). Each turn:
 * cap-gate → append user turn → assemble context → stream the assistant reply →
 * extract the letter into `current_draft` → persist + account tokens.
 */

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const NDJSON_HEADERS = {
  "Content-Type": "application/x-ndjson; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
} as const;

type LetterStreamEvent =
  | { type: "token"; text: string }
  | { type: "message"; text: string }
  | { type: "draft"; content: string }
  | { type: "done"; producedDraft: boolean; truncated: boolean; capped?: boolean }
  | { type: "error"; message: string };

export async function POST(
  request: Request,
  { params }: { params: Promise<{ conversationId: string }> },
) {
  if (!(await isAuthed())) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const { conversationId } = await params;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }
  const text =
    body && typeof body === "object" && typeof (body as { text?: unknown }).text === "string"
      ? (body as { text: string }).text.trim()
      : "";
  if (!text) {
    return NextResponse.json({ error: "text must be a non-empty string" }, { status: 400 });
  }
  if (text.length > 20_000) {
    return NextResponse.json({ error: "message too long" }, { status: 400 });
  }

  const conversation = await getConversation(conversationId);
  if (!conversation) {
    return NextResponse.json({ error: "conversation not found" }, { status: 404 });
  }
  if (conversation.status === "archived") {
    return NextResponse.json({ error: "conversation is disconnected" }, { status: 409 });
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const emit = (event: LetterStreamEvent) => {
        if (!closed) controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      };
      try {
        // The turn logic is shared with the Slack handler (runLetterTurn); the
        // route only translates its result into the NDJSON event contract.
        const outcome = await runLetterTurn({
          conversationId,
          text,
          source: "web",
          onToken: (token) => emit({ type: "token", text: token }),
          onDraft: (letter) => emit({ type: "draft", content: letter }),
        });

        if (outcome.status === "capped") {
          // Cap gate (closure #3): friendly inline note, nothing was charged.
          emit({
            type: "message",
            text: `The weekly chat budget is used up (${outcome.used}/${outcome.cap}). Your letters and drafts are safe — chat resumes next week, or raise the agent cap in Settings.`,
          });
          emit({ type: "done", producedDraft: false, truncated: false, capped: true });
          return;
        }
        if (outcome.status === "no_context") {
          emit({ type: "error", message: "conversation context could not be loaded" });
          return;
        }

        // The commentary is what the chat bubble shows (letter lives in the panel).
        emit({
          type: "message",
          text: outcome.commentary || (outcome.producedDraft ? "Drafted." : outcome.fullText),
        });
        emit({ type: "done", producedDraft: outcome.producedDraft, truncated: outcome.truncated });
      } catch (error) {
        console.error("letter chat error", error);
        emit({
          type: "error",
          message: `The draft could not be completed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        });
      } finally {
        closed = true;
        controller.close();
      }
    },
  });

  return new Response(stream, { headers: NDJSON_HEADERS });
}
