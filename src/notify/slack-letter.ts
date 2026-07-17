import type { SlackMessage } from "./blocks";

/**
 * Pure Block Kit builders for the Slack cover-letter choreography (V5 §5.4).
 * Payload in → blocks out, no network — every message the interactive flow
 * posts is built here so the thread text, buttons, and file name are unit
 * tested without a Slack workspace.
 */

/** Slug a company name for the uploaded file name (`cover-letter-<slug>.md`). */
export function companySlug(companyName: string): string {
  const slug = companyName
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return slug || "company";
}

/** The in-thread letter document file name (V5 §5.3). */
export function letterFilename(companyName: string): string {
  return `cover-letter-${companySlug(companyName)}.md`;
}

/**
 * Step 2 — the thread opener posted under the alert after "Cover letter" is
 * clicked. Invites notes or "draft it"; names the model so the picker is honest.
 */
export function buildThreadIntroMessage(input: {
  title: string;
  companyName: string;
  modelLabel: string;
}): SlackMessage {
  const text = `🖋 Cover letter for ${input.title} @ ${input.companyName}. Reply in this thread with any notes (or "draft it") and I'll write it from your uploaded materials. Model: ${input.modelLabel}.`;
  return {
    text,
    blocks: [{ type: "section", text: { type: "mrkdwn", text } }],
  };
}

/**
 * Step 3 — the short bot message posted after a draft file lands in the thread.
 * Carries the Approve button (action_id `letter_approve`, value = conversationId)
 * and an overflow with Regenerate / Switch model.
 */
export function buildDraftReadyMessage(input: {
  conversationId: string;
  truncated?: boolean;
}): SlackMessage {
  const guidance = input.truncated
    ? "Draft ready ↑ (it hit the length ceiling — ask me to tighten it). Reply to revise, or Approve to attach."
    : "Draft ready ↑ — reply to revise, or Approve to attach.";
  return {
    text: guidance,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: guidance } },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            text: { type: "plain_text", text: "Approve", emoji: false },
            style: "primary",
            action_id: "letter_approve",
            value: input.conversationId,
          },
          {
            type: "overflow",
            action_id: "letter_overflow",
            options: [
              {
                text: { type: "plain_text", text: "Regenerate", emoji: false },
                value: `regenerate:${input.conversationId}`,
              },
              {
                text: { type: "plain_text", text: "Switch model", emoji: false },
                value: `switch_model:${input.conversationId}`,
              },
            ],
          },
        ],
      },
    ],
  };
}

/**
 * Step 5 — the confirmation posted after Approve upserts the draft. Links to the
 * per-job letter page in Peregrine (absolute URL supplied by the caller).
 */
export function buildApproveConfirmation(input: {
  jobTitle: string;
  companyName: string;
  letterUrl: string;
}): SlackMessage {
  const text = `✓ Attached to ${input.companyName} · ${input.jobTitle} in Peregrine.`;
  return {
    text,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text } },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            text: { type: "plain_text", text: "Open in Peregrine", emoji: false },
            url: input.letterUrl,
          },
        ],
      },
    ],
  };
}

/** A plain-text thread reply (cap notice, error, model switch, etc.). */
export function buildThreadNotice(text: string): SlackMessage {
  return { text, blocks: [{ type: "section", text: { type: "mrkdwn", text } }] };
}
