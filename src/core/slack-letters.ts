import { getDb, type Db } from "@/db/client";
import { slackEventDedup } from "@/db/schema";
import { dashboardBaseUrl } from "@/notify/slack";
import { liveSlackPoster, type SlackPoster } from "@/notify/slack-client";
import {
  buildApproveConfirmation,
  buildDraftReadyMessage,
  buildThreadIntroMessage,
  buildThreadNotice,
  letterFilename,
} from "@/notify/slack-letter";
import {
  NoDraftToApproveError,
  approveDraft,
  bindSlackThread,
  createOrOpenConversation,
  getConversation,
  getConversationBySlackThread,
  getConversationJobMeta,
  modelLabel,
  setConversationModel,
  LETTER_WORKSPACE_MODELS,
} from "@/core/letter-workspace";
import { runLetterTurn } from "@/core/letter-turn";

/**
 * Slack interactive cover-letter handlers (V5 §5.4). These hold ALL the
 * choreography logic — conversation binding, the shared turn, the file upload,
 * approve — behind an injectable `SlackLetterDeps` so the routes stay thin and
 * the flow is unit-tested with a fake SlackPoster and mock chat, no network.
 *
 * The route layer only: verifies the signature on the raw body, acks within 3s,
 * and calls these inside `after()`.
 */

/**
 * Claim a Slack event id (dedupe, V5 §5.5). Claim-FIRST, mirroring the
 * notifications idempotency pattern: concurrent duplicate deliveries (Slack
 * retries on X-Slack-Retry-Num while the first run is in flight) see the row
 * already present and no-op. A crash after claiming loses that one turn — the
 * user simply replies again — which is the right trade vs. double-charging the
 * model on aggressive retries. Returns true when THIS call claimed it.
 */
export async function claimSlackEvent(eventId: string, db: Db = getDb()): Promise<boolean> {
  const inserted = await db
    .insert(slackEventDedup)
    .values({ eventId })
    .onConflictDoNothing()
    .returning({ eventId: slackEventDedup.eventId });
  return inserted.length > 0;
}

export interface SlackLetterDeps {
  poster: SlackPoster;
  baseUrl: string;
  createOrOpenConversation: typeof createOrOpenConversation;
  getConversation: typeof getConversation;
  getConversationBySlackThread: typeof getConversationBySlackThread;
  getConversationJobMeta: typeof getConversationJobMeta;
  bindSlackThread: typeof bindSlackThread;
  setConversationModel: typeof setConversationModel;
  runLetterTurn: typeof runLetterTurn;
  approveDraft: typeof approveDraft;
  claimEvent: (eventId: string) => Promise<boolean>;
}

/**
 * Merge overrides over the production defaults, per field. Crucially the live
 * bot poster is constructed lazily (via `??`) so tests that inject a fake poster
 * never touch `SLACK_BOT_TOKEN` — only the real routes pay for the WebClient.
 */
function resolveDeps(overrides?: Partial<SlackLetterDeps>): SlackLetterDeps {
  return {
    poster: overrides?.poster ?? liveSlackPoster(),
    baseUrl: overrides?.baseUrl ?? dashboardBaseUrl(),
    createOrOpenConversation: overrides?.createOrOpenConversation ?? createOrOpenConversation,
    getConversation: overrides?.getConversation ?? getConversation,
    getConversationBySlackThread:
      overrides?.getConversationBySlackThread ?? getConversationBySlackThread,
    getConversationJobMeta: overrides?.getConversationJobMeta ?? getConversationJobMeta,
    bindSlackThread: overrides?.bindSlackThread ?? bindSlackThread,
    setConversationModel: overrides?.setConversationModel ?? setConversationModel,
    runLetterTurn: overrides?.runLetterTurn ?? runLetterTurn,
    approveDraft: overrides?.approveDraft ?? approveDraft,
    claimEvent: overrides?.claimEvent ?? ((eventId: string) => claimSlackEvent(eventId)),
  };
}

// ---------------------------------------------------------------------------
// letter_start — open + bind the thread, post the intro (§5.4 step 2)
// ---------------------------------------------------------------------------

export interface LetterStartInput {
  jobId: string;
  channelId: string;
  /** The alert message ts — the thread all replies hang under. */
  alertTs: string;
}

export async function handleLetterStart(
  input: LetterStartInput,
  overrides?: Partial<SlackLetterDeps>,
): Promise<{ conversationId: string; posted: boolean }> {
  const deps = resolveDeps(overrides);
  const { id } = await deps.createOrOpenConversation(input.jobId);

  const existing = await deps.getConversation(id);
  const alreadyBound =
    existing?.slackChannelId === input.channelId && existing?.slackThreadTs === input.alertTs;

  await deps.bindSlackThread(id, input.channelId, input.alertTs);

  // Idempotent on a double-click: only introduce the thread once per binding.
  if (alreadyBound) return { conversationId: id, posted: false };

  const meta = await deps.getConversationJobMeta(id);
  const message = buildThreadIntroMessage({
    title: meta?.jobTitle ?? "this role",
    companyName: meta?.companyName ?? "the company",
    modelLabel: modelLabel(existing?.model ?? LETTER_WORKSPACE_MODELS[0].id),
  });
  await deps.poster.postMessage({
    channel: input.channelId,
    message,
    threadTs: input.alertTs,
  });
  return { conversationId: id, posted: true };
}

// ---------------------------------------------------------------------------
// thread message — the shared turn + file upload + draft-ready reply (§5.4 step 3)
// ---------------------------------------------------------------------------

export interface ThreadMessageInput {
  channelId: string;
  threadTs: string;
  text: string;
}

export type ThreadMessageOutcome =
  | { status: "no_conversation" }
  | { status: "archived" }
  | { status: "capped" }
  | { status: "no_context" }
  | { status: "drafted"; conversationId: string; uploaded: boolean }
  | { status: "replied_without_letter"; conversationId: string };

export async function handleThreadMessage(
  input: ThreadMessageInput,
  overrides?: Partial<SlackLetterDeps>,
): Promise<ThreadMessageOutcome> {
  const deps = resolveDeps(overrides);
  const conversation = await deps.getConversationBySlackThread(input.channelId, input.threadTs);
  if (!conversation) return { status: "no_conversation" };

  const reply = (message: ReturnType<typeof buildThreadNotice>) =>
    deps.poster.postMessage({ channel: input.channelId, message, threadTs: input.threadTs });

  if (conversation.status === "archived") {
    await reply(
      buildThreadNotice("This conversation was disconnected in Peregrine — reopen it there to continue."),
    );
    return { status: "archived" };
  }

  const outcome = await deps.runLetterTurn({
    conversationId: conversation.id,
    text: input.text,
    source: "slack",
  });

  if (outcome.status === "capped") {
    await reply(
      buildThreadNotice(
        `The weekly chat budget is used up (${outcome.used}/${outcome.cap}). Your letters and drafts are safe — chat resumes next week, or raise the agent cap in Settings.`,
      ),
    );
    return { status: "capped" };
  }
  if (outcome.status === "no_context") {
    await reply(buildThreadNotice("I couldn't load this job's context — try again from Peregrine."));
    return { status: "no_context" };
  }

  if (!outcome.letter) {
    // No markers this turn (fallback #5): surface the reply so the user is never
    // stuck; they can steer the next turn to produce the letter.
    await reply(buildThreadNotice(outcome.commentary || outcome.fullText));
    return { status: "replied_without_letter", conversationId: conversation.id };
  }

  const meta = await deps.getConversationJobMeta(conversation.id);
  const upload = await deps.poster.uploadFile({
    channel: input.channelId,
    threadTs: input.threadTs,
    filename: letterFilename(meta?.companyName ?? "company"),
    content: outcome.letter,
    title: `Cover letter — ${meta?.companyName ?? "draft"}`,
  });

  await deps.poster.postMessage({
    channel: input.channelId,
    message: buildDraftReadyMessage({
      conversationId: conversation.id,
      truncated: outcome.truncated,
    }),
    threadTs: input.threadTs,
  });

  return { status: "drafted", conversationId: conversation.id, uploaded: upload.ok };
}

// ---------------------------------------------------------------------------
// letter_approve — upsert the draft + confirm (§5.4 step 5)
// ---------------------------------------------------------------------------

export type ApproveOutcome =
  | { status: "not_found" }
  | { status: "no_draft" }
  | { status: "attached"; jobId: string };

export async function handleLetterApprove(
  conversationId: string,
  overrides?: Partial<SlackLetterDeps>,
): Promise<ApproveOutcome> {
  const deps = resolveDeps(overrides);
  const conversation = await deps.getConversation(conversationId);
  if (!conversation) return { status: "not_found" };

  const channel = conversation.slackChannelId;
  const threadTs = conversation.slackThreadTs ?? undefined;
  const reply = (message: ReturnType<typeof buildThreadNotice>) =>
    channel
      ? deps.poster.postMessage({ channel, message, threadTs })
      : Promise.resolve({ ok: false, status: 0 });

  let result;
  try {
    result = await deps.approveDraft(conversationId);
  } catch (error) {
    if (error instanceof NoDraftToApproveError) {
      await reply(buildThreadNotice("There's no draft to approve yet — reply with your notes first."));
      return { status: "no_draft" };
    }
    throw error;
  }

  await reply(
    buildApproveConfirmation({
      jobTitle: result.jobTitle,
      companyName: result.companyName,
      letterUrl: `${deps.baseUrl}/jobs/${result.jobId}/letter`,
    }),
  );
  return { status: "attached", jobId: result.jobId };
}

// ---------------------------------------------------------------------------
// overflow — Regenerate / Switch model (§5.4 step 3 overflow)
// ---------------------------------------------------------------------------

export async function handleOverflow(
  value: string,
  overrides?: Partial<SlackLetterDeps>,
): Promise<{ status: string }> {
  const deps = resolveDeps(overrides);
  const [kind, conversationId] = value.split(":");
  if (!conversationId) return { status: "ignored" };
  const conversation = await deps.getConversation(conversationId);
  if (!conversation?.slackChannelId || !conversation.slackThreadTs) return { status: "no_thread" };
  const channel = conversation.slackChannelId;
  const threadTs = conversation.slackThreadTs;

  if (kind === "switch_model") {
    const next =
      LETTER_WORKSPACE_MODELS.find((m) => m.id !== conversation.model) ?? LETTER_WORKSPACE_MODELS[0];
    await deps.setConversationModel(conversationId, next.id);
    await deps.poster.postMessage({
      channel,
      message: buildThreadNotice(`Model switched to ${next.label}. Reply with a note and I'll redraft.`),
      threadTs,
    });
    return { status: "model_switched" };
  }

  if (kind === "regenerate") {
    // Re-run the shared turn with a fresh-take instruction on the same thread.
    return (
      await handleThreadMessage(
        {
          channelId: channel,
          threadTs,
          text: "Regenerate the cover letter with a fresh take, keeping my instructions.",
        },
        overrides,
      )
    ).status === "drafted"
      ? { status: "regenerated" }
      : { status: "regenerate_incomplete" };
  }

  return { status: "ignored" };
}

// ---------------------------------------------------------------------------
// Events API envelope — dispatch a thread `message` event (§5.4 step 3)
// ---------------------------------------------------------------------------

export interface SlackMessageEvent {
  type?: string;
  subtype?: string;
  channel?: string;
  thread_ts?: string;
  ts?: string;
  text?: string;
  bot_id?: string;
  user?: string;
}

export interface SlackEventEnvelope {
  type?: string;
  challenge?: string;
  event_id?: string;
  event?: SlackMessageEvent;
}

/** Self-loop guard: our own thread posts carry a bot_id / bot_message subtype. */
export function isBotEvent(event: SlackMessageEvent): boolean {
  return Boolean(event.bot_id) || event.subtype === "bot_message";
}

export type EventCallbackOutcome =
  | { status: "ignored"; reason: string }
  | ThreadMessageOutcome;

/**
 * Handle an `event_callback` envelope. Ignores everything that isn't a genuine
 * human thread reply — non-message events, edited/deleted subtypes, our own bot
 * posts (self-loop guard), non-threaded messages, thread parents — then dedupes
 * by `event_id` (claim-first) before running the shared turn.
 */
export async function handleEventCallback(
  envelope: SlackEventEnvelope,
  overrides?: Partial<SlackLetterDeps>,
): Promise<EventCallbackOutcome> {
  const event = envelope.event;
  if (!event || event.type !== "message") return { status: "ignored", reason: "not_message" };
  if (event.subtype) return { status: "ignored", reason: `subtype:${event.subtype}` };
  if (isBotEvent(event)) return { status: "ignored", reason: "bot" };

  const text = event.text?.trim();
  if (!event.channel || !event.thread_ts || !text) {
    return { status: "ignored", reason: "not_thread_reply" };
  }
  // A thread parent broadcast carries thread_ts === ts; only replies proceed.
  if (event.thread_ts === event.ts) return { status: "ignored", reason: "thread_parent" };

  if (envelope.event_id) {
    const claim = overrides?.claimEvent ?? ((id: string) => claimSlackEvent(id));
    const fresh = await claim(envelope.event_id);
    if (!fresh) return { status: "ignored", reason: "duplicate" };
  }

  return handleThreadMessage(
    { channelId: event.channel, threadTs: event.thread_ts, text },
    overrides,
  );
}

// ---------------------------------------------------------------------------
// Interactivity payload — dispatch block_actions (§5.4 steps 1, 3, 5)
// ---------------------------------------------------------------------------

export interface SlackBlockAction {
  action_id?: string;
  value?: string;
  selected_option?: { value?: string };
}

export interface SlackInteractionPayload {
  type?: string;
  channel?: { id?: string };
  message?: { ts?: string };
  actions?: SlackBlockAction[];
}

export type InteractionOutcome =
  | { status: "ignored"; reason: string }
  | { kind: "letter_start"; result: Awaited<ReturnType<typeof handleLetterStart>> }
  | { kind: "letter_approve"; result: ApproveOutcome }
  | { kind: "letter_overflow"; result: Awaited<ReturnType<typeof handleOverflow>> };

/**
 * Dispatch a verified interactivity payload. `letter_start` threads under the
 * clicked alert message (payload.message.ts); `letter_approve` and the overflow
 * carry the conversation id in the action value.
 */
export async function handleInteraction(
  payload: SlackInteractionPayload,
  overrides?: Partial<SlackLetterDeps>,
): Promise<InteractionOutcome> {
  if (payload.type !== "block_actions") return { status: "ignored", reason: "not_block_actions" };
  const action = payload.actions?.[0];
  if (!action?.action_id) return { status: "ignored", reason: "no_action" };

  if (action.action_id === "letter_start") {
    const jobId = action.value;
    const channelId = payload.channel?.id;
    const alertTs = payload.message?.ts;
    if (!jobId || !channelId || !alertTs) return { status: "ignored", reason: "missing_start_fields" };
    return {
      kind: "letter_start",
      result: await handleLetterStart({ jobId, channelId, alertTs }, overrides),
    };
  }

  if (action.action_id === "letter_approve") {
    if (!action.value) return { status: "ignored", reason: "missing_conversation" };
    return { kind: "letter_approve", result: await handleLetterApprove(action.value, overrides) };
  }

  if (action.action_id === "letter_overflow") {
    const value = action.selected_option?.value;
    if (!value) return { status: "ignored", reason: "missing_overflow_value" };
    return { kind: "letter_overflow", result: await handleOverflow(value, overrides) };
  }

  return { status: "ignored", reason: `unknown_action:${action.action_id}` };
}
