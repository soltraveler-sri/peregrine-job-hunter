"use client";

import Link from "next/link";
import { useRef, useState, type FormEvent } from "react";
import { Button, Panel, Pill, ScoreNumeral, cx } from "@/components/ui";
import { AutoSubmitSelect } from "@/components/ui/AutoSubmitSelect";
import { CopyButton } from "@/components/ui/CopyButton";
import { LETTER_CLOSE, LETTER_OPEN } from "@/core/letter-context";
import { approve, disconnect, saveDraft, setModel } from "./actions";

/**
 * The connected-conversation surface (V5 §2.D–E): chat on the left, the live
 * working draft on the right (the artifacts pattern). Assistant turns stream
 * over NDJSON from /api/letters/[id]/messages; the letter is split out of the
 * ⟦LETTER⟧ markers into the draft panel while commentary stays in the bubble.
 * Approve & attach is THE single bone action of this view.
 */

export interface UiMessage {
  id: string;
  role: "user" | "assistant";
  body: string;
  producedDraft: boolean;
  /** Full text to seed the draft from when a turn lacks markers (fallback #5). */
  draftText?: string;
  /** Where the turn came from — Slack turns are tagged on the web surface (§16). */
  source?: "web" | "slack";
}

interface StreamEvent {
  type: "token" | "message" | "draft" | "done" | "error";
  message?: string;
  text?: string;
  content?: string;
  producedDraft?: boolean;
  truncated?: boolean;
  capped?: boolean;
}

/** Client-side live split of partial streamed text (mirrors extractLetter). */
function liveSplit(raw: string): { commentary: string; letter: string } {
  const openIdx = raw.indexOf(LETTER_OPEN);
  if (openIdx === -1) return { commentary: raw, letter: "" };
  const before = raw.slice(0, openIdx);
  const after = raw.slice(openIdx + LETTER_OPEN.length);
  const closeIdx = after.indexOf(LETTER_CLOSE);
  if (closeIdx === -1) return { commentary: before, letter: after };
  const letter = after.slice(0, closeIdx);
  const trailing = after.slice(closeIdx + LETTER_CLOSE.length);
  return { commentary: `${before}${trailing}`.trim(), letter };
}

function wordCount(text: string): number {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

export function Conversation({
  conversationId,
  jobId,
  jobTitle,
  companyName,
  score,
  workplaceLabel,
  model,
  models,
  initialMessages,
  initialDraft,
  draftAttached,
  hasAssembledDraft,
  approvedAgoLabel,
}: {
  conversationId: string;
  jobId: string;
  jobTitle: string;
  companyName: string;
  score: number | null;
  workplaceLabel: string | null;
  model: string;
  models: { id: string; label: string }[];
  initialMessages: UiMessage[];
  initialDraft: string;
  draftAttached: boolean;
  hasAssembledDraft: boolean;
  approvedAgoLabel: string | null;
}) {
  const [messages, setMessages] = useState<UiMessage[]>(initialMessages);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState(initialDraft);
  const [liveCommentary, setLiveCommentary] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const chatRef = useRef<HTMLDivElement>(null);

  // Once the user starts a fresh turn or edits the draft, the "attached" badge
  // no longer describes what's in the panel.
  const [attachedState, setAttachedState] = useState(draftAttached);

  function scrollDown() {
    setTimeout(() => {
      chatRef.current?.scrollTo({ top: chatRef.current.scrollHeight, behavior: "smooth" });
    }, 30);
  }

  async function send(event?: FormEvent) {
    event?.preventDefault();
    const content = input.trim();
    if (!content || busy) return;
    setInput("");
    setBusy(true);
    setError(null);
    setAttachedState(false);
    setMessages((current) => [
      ...current,
      { id: `local-${Date.now()}`, role: "user", body: content, producedDraft: false },
    ]);
    setLiveCommentary("");
    scrollDown();

    let raw = "";
    let finalCommentary: string | null = null;
    let producedDraft = false;
    let streamError: string | null = null;
    try {
      const response = await fetch(`/api/letters/${conversationId}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: content }),
      });
      if (!response.ok || !response.body) {
        const data = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error ?? `Chat request failed (${response.status}).`);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const handle = (line: string) => {
        const event = JSON.parse(line) as StreamEvent;
        if (event.type === "token" && event.text) {
          raw += event.text;
          const split = liveSplit(raw);
          setLiveCommentary(split.commentary);
          if (split.letter) setDraft(split.letter.trim());
          scrollDown();
        } else if (event.type === "draft" && typeof event.content === "string") {
          setDraft(event.content);
          producedDraft = true;
        } else if (event.type === "message" && typeof event.text === "string") {
          finalCommentary = event.text;
        } else if (event.type === "error") {
          // The route emits errors with `message` (older shape used `text`) —
          // accept both so a failed turn is never a silent "…" bubble.
          streamError = event.message ?? event.text ?? "The draft could not be completed.";
          setError(streamError);
        }
      };
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line) handle(line);
          newline = buffer.indexOf("\n");
        }
      }
      const tail = buffer.trim();
      if (tail) handle(tail);
    } catch (cause) {
      streamError = cause instanceof Error ? cause.message : String(cause);
      setError(streamError);
    } finally {
      const body = (finalCommentary ?? liveSplit(raw).commentary ?? "").trim();
      setMessages((current) => [
        ...current,
        {
          id: `local-a-${Date.now()}`,
          role: "assistant",
          body:
            body ||
            (producedDraft
              ? "Drafted."
              : streamError
                ? `✕ ${streamError} — your message was not answered; send it again to retry.`
                : "…"),
          producedDraft,
          draftText: producedDraft ? undefined : raw.trim() || undefined,
        },
      ]);
      setLiveCommentary(null);
      setBusy(false);
      scrollDown();
    }
  }

  return (
    <div className="flex flex-col gap-4">
      {/* Target strip */}
      <Panel>
        <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
          <ScoreNumeral score={score} size={30} showMeta={false} />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="truncate font-serif text-[19px] font-medium text-platinum">
                {jobTitle}
              </span>
              <span className="text-sm text-mid">{companyName}</span>
              {workplaceLabel && <span className="tlm">{workplaceLabel}</span>}
            </div>
            <Link
              href={`/jobs/${jobId}`}
              className="mt-0.5 inline-block font-mono text-[9px] uppercase tracking-[0.16em] text-faint transition-colors hover:text-mid"
            >
              ↳ open job detail
            </Link>
          </div>
          <div className="flex items-center gap-3">
            <form action={setModel} className="flex items-center gap-2">
              <input type="hidden" name="conversationId" value={conversationId} />
              <span className="tlm">model</span>
              <AutoSubmitSelect
                name="model"
                defaultValue={model}
                options={models.map((m) => [m.id, m.label])}
                className="rounded-[4px] border border-hairline-2 bg-black/40 px-2 py-1 font-mono text-[10px] text-body outline-none focus:border-[rgba(231,226,216,0.32)]"
              />
            </form>
            <form action={disconnect}>
              <input type="hidden" name="conversationId" value={conversationId} />
              <button
                type="submit"
                className="font-mono text-[9px] uppercase tracking-[0.16em] text-faint transition-colors hover:text-bone"
              >
                Disconnect
              </button>
            </form>
          </div>
        </div>
      </Panel>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        {/* Conversation column */}
        <Panel label="Conversation" flush>
          <div ref={chatRef} className="flex max-h-[52vh] flex-col gap-4 overflow-y-auto px-5 py-4">
            {messages.length === 0 && !busy && (
              <p className="py-6 text-center text-xs text-mid">
                Ask for a draft — e.g. &ldquo;Draft it, lead with the payments work.&rdquo;
              </p>
            )}
            {messages.map((message) => (
              <div
                key={message.id}
                className={cx("flex flex-col gap-1", message.role === "user" && "items-end")}
              >
                <span className="font-mono text-[8px] uppercase tracking-[0.18em] text-faint">
                  {message.role === "user" ? "you" : "◇ assistant"}
                  {message.source === "slack" && (
                    <span className="ml-1.5 text-mid">· via slack</span>
                  )}
                </span>
                <div
                  className={cx(
                    "max-w-[92%] whitespace-pre-wrap rounded-[6px] px-3 py-2 text-xs leading-relaxed",
                    message.role === "user"
                      ? "bg-[rgba(231,226,216,.07)] text-body [border:1px_solid_rgba(231,226,216,.13)]"
                      : "bg-[rgba(231,226,216,.035)] text-mid",
                  )}
                >
                  {message.body}
                </div>
                {message.role === "assistant" && message.producedDraft && (
                  <span className="font-mono text-[8px] uppercase tracking-[0.16em] text-faint">
                    →→→ draft updated in the panel
                  </span>
                )}
                {message.role === "assistant" &&
                  !message.producedDraft &&
                  message.draftText && (
                    <button
                      type="button"
                      onClick={() => {
                        setDraft(message.draftText!);
                        setAttachedState(false);
                      }}
                      className="self-start font-mono text-[8px] uppercase tracking-[0.16em] text-faint transition-colors hover:text-body"
                    >
                      Use as draft →
                    </button>
                  )}
              </div>
            ))}
            {busy && (
              <div className="flex flex-col gap-1">
                <span className="font-mono text-[8px] uppercase tracking-[0.18em] text-faint">
                  ◇ assistant
                </span>
                <div className="max-w-[92%] rounded-[6px] bg-[rgba(231,226,216,.035)] px-3 py-2 text-xs leading-relaxed text-mid">
                  {liveCommentary && liveCommentary.length > 0 ? (
                    <span className="whitespace-pre-wrap">{liveCommentary}</span>
                  ) : (
                    <span className="flex items-center gap-2 text-dim">
                      <span className="pulse size-1.5 rounded-full bg-body" /> drafting…
                    </span>
                  )}
                </div>
              </div>
            )}
            {error && (
              <div className="rounded-[6px] px-3 py-2 text-xs leading-relaxed text-bone [border:1px_solid_rgba(231,226,216,.28)]">
                {error}
              </div>
            )}
          </div>
          <form
            onSubmit={(event) => void send(event)}
            className="relative flex items-end gap-2 border-t px-4 py-3"
            style={{ borderColor: "var(--pg-rule-faint)" }}
          >
            <textarea
              value={input}
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  void send();
                }
              }}
              rows={2}
              placeholder="⌨ message…  (⌘↵ to send)"
              disabled={busy}
              className="w-full resize-none rounded-[4px] border border-hairline-2 bg-black/35 p-2.5 text-xs leading-relaxed text-body outline-none placeholder:text-faint focus:border-[rgba(231,226,216,.3)] disabled:opacity-50"
            />
            <Button type="submit" variant="ghost" disabled={busy || !input.trim()}>
              Send
            </Button>
          </form>
        </Panel>

        {/* Working draft panel */}
        <Panel
          label="Working draft"
          aside={
            attachedState ? (
              <Pill tone="signal">ATTACHED · workspace{approvedAgoLabel ? ` · ${approvedAgoLabel}` : ""}</Pill>
            ) : (
              <span className="tlm">draft · not yet attached</span>
            )
          }
          flush
        >
          <div className="px-5 py-4">
            <textarea
              id="workspace-draft"
              value={draft}
              onChange={(event) => {
                setDraft(event.target.value);
                setAttachedState(false);
              }}
              rows={18}
              placeholder="The letter appears here once you ask for a draft — editable any time."
              className="w-full resize-y rounded-[4px] border border-hairline-2 bg-obsidian/40 p-4 font-serif text-[15px] leading-relaxed text-ink outline-none focus:border-[rgba(231,226,216,.32)]"
              style={{ fontFamily: "var(--font-display)" }}
            />
            <div className="mt-2 flex items-center justify-between">
              <span className="tlm">{wordCount(draft)} words</span>
              <div className="flex items-center gap-2">
                <form action={saveDraft}>
                  <input type="hidden" name="conversationId" value={conversationId} />
                  <input type="hidden" name="content" value={draft} />
                  <Button type="submit" variant="ghost">
                    Save edit
                  </Button>
                </form>
                <CopyButton targetId="workspace-draft" />
              </div>
            </div>

            {/* THE bone action — one per view */}
            <div className="mt-4 border-t pt-4" style={{ borderColor: "var(--pg-rule-faint)" }}>
              {!confirming ? (
                <>
                  <Button
                    variant="primary"
                    className="w-full justify-center"
                    disabled={!draft.trim()}
                    onClick={() => setConfirming(true)}
                  >
                    ★ Approve &amp; attach
                  </Button>
                  <p className="mt-2 text-center font-mono text-[9px] text-faint">
                    attaches to {companyName} · {jobTitle}
                  </p>
                </>
              ) : (
                <form action={approve} className="flex flex-col gap-2.5">
                  <input type="hidden" name="conversationId" value={conversationId} />
                  <input type="hidden" name="content" value={draft} />
                  <p className="text-xs leading-relaxed text-mid">
                    Attach this letter to{" "}
                    <span className="text-body">
                      {companyName} · {jobTitle}
                    </span>
                    ?
                    {hasAssembledDraft && (
                      <span className="mt-1 block text-bone">
                        This replaces the block-assembled draft currently attached.
                      </span>
                    )}
                  </p>
                  <div className="flex items-center gap-2">
                    <Button type="submit" variant="primary" className="justify-center">
                      Confirm &amp; attach
                    </Button>
                    <button
                      type="button"
                      onClick={() => setConfirming(false)}
                      className="font-mono text-[9px] uppercase tracking-[0.16em] text-faint transition-colors hover:text-mid"
                    >
                      Cancel
                    </button>
                  </div>
                </form>
              )}
            </div>
          </div>
        </Panel>
      </div>
    </div>
  );
}
