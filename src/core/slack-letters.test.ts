import { describe, expect, it, vi } from "vitest";
import {
  handleEventCallback,
  handleInteraction,
  handleLetterApprove,
  handleLetterStart,
  handleThreadMessage,
  isBotEvent,
  type SlackLetterDeps,
} from "./slack-letters";
import { NoDraftToApproveError } from "./letter-workspace";
import type { SlackPoster } from "@/notify/slack-client";
import type { RunLetterTurnResult } from "./letter-turn";
import type { LetterConversationRecord } from "@/db/schema";

/**
 * Slack interactive handler logic (V5 §5.4) with a fake SlackPoster and injected
 * workspace functions — no network, no DB. Covers: letter_start binds the thread
 * and posts an intro; a thread message runs the shared turn (source='slack') and
 * uploads the letter file; approve upserts the draft; and the events guards
 * (bot self-loop, event_id dedupe).
 */

function conversation(overrides: Partial<LetterConversationRecord> = {}): LetterConversationRecord {
  return {
    id: "conv-1",
    jobId: "job-1",
    model: "claude-sonnet-5",
    status: "active",
    currentDraft: null,
    currentDraftMessageId: null,
    slackChannelId: null,
    slackThreadTs: null,
    createdAt: new Date(),
    lastMessageAt: new Date(),
    ...overrides,
  } as LetterConversationRecord;
}

function fakePoster(): SlackPoster & {
  postMessage: ReturnType<typeof vi.fn>;
  uploadFile: ReturnType<typeof vi.fn>;
} {
  const postMessage = vi.fn(async () => ({ ok: true, ts: "9.9", channel: "C1", status: 200 }));
  const uploadFile = vi.fn(async () => ({ ok: true }));
  return { postMessage, uploadFile } as never;
}

const draftedTurn: RunLetterTurnResult = {
  status: "ok",
  producedDraft: true,
  letter: "Dear Stripe team, …",
  commentary: "Drafted.",
  fullText: "Drafted.\n⟦LETTER⟧Dear Stripe team, …⟦/LETTER⟧",
  truncated: false,
  model: "claude-sonnet-5",
  assistantMessageId: "m1",
  tokensIn: 10,
  tokensOut: 20,
};

function deps(overrides: Partial<SlackLetterDeps> = {}): {
  deps: Partial<SlackLetterDeps>;
  poster: ReturnType<typeof fakePoster>;
  spies: Record<string, ReturnType<typeof vi.fn>>;
} {
  const poster = fakePoster();
  const createOrOpenConversation = vi.fn(async () => ({ id: "conv-1", created: true }));
  const bindSlackThread = vi.fn(async () => {});
  const getConversation = vi.fn(async () => conversation());
  const getConversationBySlackThread = vi.fn(async () => conversation({ slackChannelId: "C1", slackThreadTs: "100.1" }));
  const getConversationJobMeta = vi.fn(async () => ({ jobId: "job-1", jobTitle: "Group PM", companyName: "Stripe" }));
  const runLetterTurn = vi.fn(async () => draftedTurn);
  const approveDraft = vi.fn(async () => ({ jobId: "job-1", jobTitle: "Group PM", companyName: "Stripe", replacedAssembled: false }));
  const setConversationModel = vi.fn(async () => true);
  const claimEvent = vi.fn(async () => true);

  const base: Partial<SlackLetterDeps> = {
    poster,
    baseUrl: "https://peregrine.example",
    createOrOpenConversation: createOrOpenConversation as never,
    bindSlackThread: bindSlackThread as never,
    getConversation: getConversation as never,
    getConversationBySlackThread: getConversationBySlackThread as never,
    getConversationJobMeta: getConversationJobMeta as never,
    runLetterTurn: runLetterTurn as never,
    approveDraft: approveDraft as never,
    setConversationModel: setConversationModel as never,
    claimEvent: claimEvent as never,
    ...overrides,
  };
  return {
    deps: base,
    poster,
    spies: {
      createOrOpenConversation,
      bindSlackThread,
      getConversation,
      getConversationBySlackThread,
      getConversationJobMeta,
      runLetterTurn,
      approveDraft,
      setConversationModel,
      claimEvent,
    },
  };
}

describe("handleLetterStart", () => {
  it("opens the conversation, binds it to the alert thread, and posts an intro", async () => {
    const { deps: d, poster, spies } = deps();
    const result = await handleLetterStart({ jobId: "job-1", channelId: "C1", alertTs: "100.1" }, d);

    expect(result).toEqual({ conversationId: "conv-1", posted: true });
    expect(spies.createOrOpenConversation).toHaveBeenCalledWith("job-1");
    expect(spies.bindSlackThread).toHaveBeenCalledWith("conv-1", "C1", "100.1");
    expect(poster.postMessage).toHaveBeenCalledTimes(1);
    expect(poster.postMessage.mock.calls[0][0]).toMatchObject({ channel: "C1", threadTs: "100.1" });
  });

  it("is idempotent on a double-click — no second intro when already bound to the thread", async () => {
    const { deps: d, poster } = deps({
      getConversation: (async () => conversation({ slackChannelId: "C1", slackThreadTs: "100.1" })) as never,
    });
    const result = await handleLetterStart({ jobId: "job-1", channelId: "C1", alertTs: "100.1" }, d);
    expect(result.posted).toBe(false);
    expect(poster.postMessage).not.toHaveBeenCalled();
  });
});

describe("handleThreadMessage", () => {
  it("runs the shared turn as source='slack', uploads the letter file, posts draft-ready", async () => {
    const { deps: d, poster, spies } = deps();
    const result = await handleThreadMessage({ channelId: "C1", threadTs: "100.1", text: "make it warmer" }, d);

    expect(result).toEqual({ status: "drafted", conversationId: "conv-1", uploaded: true });
    expect(spies.runLetterTurn).toHaveBeenCalledWith({ conversationId: "conv-1", text: "make it warmer", source: "slack" });
    expect(poster.uploadFile).toHaveBeenCalledTimes(1);
    expect(poster.uploadFile.mock.calls[0][0]).toMatchObject({
      channel: "C1",
      threadTs: "100.1",
      filename: "cover-letter-stripe.md",
      content: "Dear Stripe team, …",
    });
    // Draft-ready message carries the Approve button.
    const posted = JSON.stringify(poster.postMessage.mock.calls.at(-1)?.[0]);
    expect(posted).toContain("letter_approve");
  });

  it("ignores a reply in a thread with no bound conversation", async () => {
    const { deps: d, poster } = deps({ getConversationBySlackThread: (async () => null) as never });
    const result = await handleThreadMessage({ channelId: "C1", threadTs: "x", text: "hi" }, d);
    expect(result).toEqual({ status: "no_conversation" });
    expect(poster.uploadFile).not.toHaveBeenCalled();
  });

  it("posts a cap notice and no file when the budget is exhausted", async () => {
    const { deps: d, poster } = deps({
      runLetterTurn: (async () => ({ status: "capped", used: 100, cap: 100 })) as never,
    });
    const result = await handleThreadMessage({ channelId: "C1", threadTs: "100.1", text: "hi" }, d);
    expect(result).toEqual({ status: "capped" });
    expect(poster.uploadFile).not.toHaveBeenCalled();
    expect(JSON.stringify(poster.postMessage.mock.calls[0][0])).toContain("weekly chat budget");
  });
});

describe("handleLetterApprove", () => {
  it("upserts the draft and posts a confirmation with the letter link", async () => {
    const { deps: d, poster, spies } = deps();
    const result = await handleLetterApprove("conv-1", {
      ...d,
      getConversation: (async () => conversation({ slackChannelId: "C1", slackThreadTs: "100.1" })) as never,
    });
    expect(result).toEqual({ status: "attached", jobId: "job-1" });
    expect(spies.approveDraft).toHaveBeenCalledWith("conv-1");
    expect(JSON.stringify(poster.postMessage.mock.calls.at(-1)?.[0])).toContain(
      "https://peregrine.example/jobs/job-1/letter",
    );
  });

  it("reports no_draft (and does not throw) when there is nothing to approve", async () => {
    const { deps: d } = deps({
      getConversation: (async () => conversation({ slackChannelId: "C1", slackThreadTs: "100.1" })) as never,
      approveDraft: (async () => {
        throw new NoDraftToApproveError();
      }) as never,
    });
    const result = await handleLetterApprove("conv-1", d);
    expect(result).toEqual({ status: "no_draft" });
  });
});

describe("handleEventCallback — guards", () => {
  const base = { type: "message", channel: "C1", thread_ts: "100.1", ts: "100.2", text: "warmer" };

  it("ignores the bot's own posts (self-loop guard)", async () => {
    const { deps: d, spies } = deps();
    const result = await handleEventCallback({ event: { ...base, bot_id: "B1" } }, d);
    expect(result).toEqual({ status: "ignored", reason: "bot" });
    expect(spies.runLetterTurn).not.toHaveBeenCalled();
    expect(isBotEvent({ ...base, bot_id: "B1" })).toBe(true);
  });

  it("ignores a duplicate event_id (dedupe claim already taken)", async () => {
    const { deps: d, spies } = deps({ claimEvent: (async () => false) as never });
    const result = await handleEventCallback({ event_id: "Ev1", event: base }, d);
    expect(result).toEqual({ status: "ignored", reason: "duplicate" });
    expect(spies.runLetterTurn).not.toHaveBeenCalled();
  });

  it("ignores a non-threaded message", async () => {
    const { deps: d } = deps();
    const result = await handleEventCallback({ event: { type: "message", channel: "C1", ts: "1", text: "hi" } }, d);
    expect(result).toEqual({ status: "ignored", reason: "not_thread_reply" });
  });

  it("dispatches a genuine thread reply to the turn handler", async () => {
    const { deps: d, spies } = deps();
    const result = await handleEventCallback({ event_id: "Ev2", event: base }, d);
    expect(spies.claimEvent).toHaveBeenCalledWith("Ev2");
    expect(spies.runLetterTurn).toHaveBeenCalledWith({ conversationId: "conv-1", text: "warmer", source: "slack" });
    expect(result).toMatchObject({ status: "drafted" });
  });
});

describe("handleInteraction — dispatch", () => {
  it("routes letter_start with the clicked alert message ts", async () => {
    const { deps: d, spies } = deps();
    const result = await handleInteraction(
      {
        type: "block_actions",
        channel: { id: "C1" },
        message: { ts: "100.1" },
        actions: [{ action_id: "letter_start", value: "job-1" }],
      },
      d,
    );
    expect(result).toMatchObject({ kind: "letter_start" });
    expect(spies.bindSlackThread).toHaveBeenCalledWith("conv-1", "C1", "100.1");
  });

  it("routes letter_approve by conversation id", async () => {
    const { deps: d, spies } = deps({
      getConversation: (async () => conversation({ slackChannelId: "C1", slackThreadTs: "100.1" })) as never,
    });
    const result = await handleInteraction(
      { type: "block_actions", actions: [{ action_id: "letter_approve", value: "conv-1" }] },
      d,
    );
    expect(result).toMatchObject({ kind: "letter_approve", result: { status: "attached" } });
    expect(spies.approveDraft).toHaveBeenCalledWith("conv-1");
  });

  it("ignores an unknown action", async () => {
    const { deps: d } = deps();
    const result = await handleInteraction(
      { type: "block_actions", actions: [{ action_id: "nope" }] },
      d,
    );
    expect(result).toMatchObject({ status: "ignored" });
  });
});
