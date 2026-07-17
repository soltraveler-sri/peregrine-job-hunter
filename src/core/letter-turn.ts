import { streamChat } from "@/llm/chat";
import { recordUsage, tryConsume, type ConsumeResult } from "@/llm/caps";
import { extractLetter } from "@/core/letter-context";
import {
  appendMessage,
  listMessages,
  loadConversationContext,
  updateCurrentDraft,
  WORKSPACE_CHAT_EFFORT,
  WORKSPACE_MAX_OUTPUT_TOKENS,
  type LoadedContext,
} from "@/core/letter-workspace";

/**
 * The ONE letter-authoring turn (V5 §4.1), shared by the web NDJSON route and
 * the Slack thread handler so the two surfaces cannot drift (closure #1). One
 * turn: cap-gate → append the user message → assemble context → chat → extract
 * the letter → persist the assistant turn → update `current_draft` → account
 * tokens. The web route wraps this in an NDJSON stream (its event behavior is
 * unchanged); the Slack handler wraps the same result into a file upload + a
 * thread reply. Non-streaming from the model's side — the optional `onToken`
 * only mirrors tokens to the web stream; Slack passes none.
 *
 * All composed operations are injectable so the shared logic is unit-testable
 * with a mock chat and no database (the tests exercise the exact ordering the
 * production route depends on).
 */

export interface LetterTurnDeps {
  consume: (kind: "agent") => Promise<ConsumeResult>;
  loadContext: (conversationId: string) => Promise<LoadedContext | null>;
  appendMessage: typeof appendMessage;
  listMessages: typeof listMessages;
  chat: typeof streamChat;
  updateCurrentDraft: typeof updateCurrentDraft;
  record: typeof recordUsage;
}

export function defaultLetterTurnDeps(): LetterTurnDeps {
  return {
    consume: (kind) => tryConsume(kind),
    loadContext: (id) => loadConversationContext(id),
    appendMessage,
    listMessages,
    chat: streamChat,
    updateCurrentDraft,
    record: recordUsage,
  };
}

export type RunLetterTurnResult =
  | { status: "capped"; used: number; cap: number }
  | { status: "no_context" }
  | {
      status: "ok";
      producedDraft: boolean;
      /** The extracted letter, or null when the turn produced no markers. */
      letter: string | null;
      /** Chat commentary (letter markers removed) — what a bubble/reply shows. */
      commentary: string;
      /** The raw assistant text (markers intact) as persisted. */
      fullText: string;
      truncated: boolean;
      model: string;
      assistantMessageId: string;
      tokensIn: number;
      tokensOut: number;
    };

export interface RunLetterTurnInput {
  conversationId: string;
  text: string;
  source: "web" | "slack";
  /** Mirror model tokens as they stream (web NDJSON). Slack omits this. */
  onToken?: (token: string) => void;
  /** Fired the moment `current_draft` is updated, before token accounting. */
  onDraft?: (letter: string) => void;
  /** Partial dependency overrides for tests. */
  deps?: Partial<LetterTurnDeps>;
}

export async function runLetterTurn(input: RunLetterTurnInput): Promise<RunLetterTurnResult> {
  const deps: LetterTurnDeps = { ...defaultLetterTurnDeps(), ...input.deps };

  // Cap gate (closure #3): exhausted → no call, no persistence (nothing was
  // charged; the caller shows a friendly note and the user retries next window).
  const consume = await deps.consume("agent");
  if (!consume.allowed) return { status: "capped", used: consume.used, cap: consume.cap };

  const context = await deps.loadContext(input.conversationId);
  if (!context) return { status: "no_context" };

  // Persist the user turn first, then build history (which includes it).
  await deps.appendMessage({
    conversationId: input.conversationId,
    role: "user",
    source: input.source,
    content: input.text,
  });
  const history = await deps.listMessages(input.conversationId);
  const messages = history.map((message) => ({
    role: message.role,
    content: message.content,
  }));

  const result = await deps.chat(
    {
      model: context.model,
      effort: WORKSPACE_CHAT_EFFORT,
      system: context.systemBlocks,
      messages,
      maxOutputTokens: WORKSPACE_MAX_OUTPUT_TOKENS,
    },
    { onToken: input.onToken },
  );

  const { letter, commentary } = extractLetter(result.text);
  const producedDraft = letter !== null;

  const assistant = await deps.appendMessage({
    conversationId: input.conversationId,
    role: "assistant",
    source: input.source,
    content: result.text,
    producedDraft,
    model: context.model,
    tokensIn: result.tokensIn,
    tokensOut: result.tokensOut,
  });

  if (letter) {
    await deps.updateCurrentDraft(input.conversationId, letter, assistant.id);
    input.onDraft?.(letter);
  }

  // tryConsume already counted the call; record tokens + cost.
  await deps.record("agent", context.model, result.tokensIn, result.tokensOut);

  return {
    status: "ok",
    producedDraft,
    letter,
    commentary,
    fullText: result.text,
    truncated: result.truncated,
    model: context.model,
    assistantMessageId: assistant.id,
    tokensIn: result.tokensIn,
    tokensOut: result.tokensOut,
  };
}
