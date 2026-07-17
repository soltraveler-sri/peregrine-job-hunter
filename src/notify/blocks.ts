/**
 * Slack Block Kit builders (DESIGN.md §9) — pure functions, payload in →
 * blocks out, deliberately separated from sending so the dashboard (PR-6)
 * can render previews from the same payloads.
 *
 * Degrades gracefully: missing comp, null score (cap_exceeded /
 * enrichment_failed) — never emits a block payload that violates Slack's
 * limits (header ≤150 chars, section text ≤3000, ≤10 context elements,
 * ≤50 blocks).
 */

const HEADER_LIMIT = 150;
const SECTION_LIMIT = 2900;

function truncate(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

function formatComp(
  compMin: number | null | undefined,
  compMax: number | null | undefined,
  currency: string | null | undefined,
): string | null {
  if (!compMin && !compMax) return null;
  const fmt = (n: number) => `${Math.round(n / 1000)}k`;
  const cur = currency && currency !== "USD" ? ` ${currency}` : "$";
  if (compMin && compMax && compMin !== compMax) return `${cur}${fmt(compMin)}–${fmt(compMax)}`;
  return `${cur}${fmt(compMax ?? compMin ?? 0)}`;
}

function minutesSince(from: Date, now: Date): number {
  return Math.max(0, Math.round((now.getTime() - from.getTime()) / 60_000));
}

/**
 * Ballpark "n ago" for the freshness field (DESIGN-V2 §5.6 visibility). Coarse
 * by design — the operator wants the hour/day, not the minute.
 */
function humanizeAgo(ms: number): string {
  const min = Math.max(0, Math.round(ms / 60_000));
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const hours = Math.round(min / 60);
  if (hours < 36) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

/**
 * Best estimate of when a role went live, for the Slack alert. Prefers the
 * source's `postedAt`; when absent, falls back to `firstSeenAt` (our catch
 * time — within one poll interval of the real posting in steady state) and
 * marks it an estimate. This is the user-facing freshness confidence signal:
 * an alert should always read as minutes-to-hours old, never days.
 */
export function postedAgoLabel(
  postedAt: Date | null | undefined,
  firstSeenAt: Date,
  now: Date,
): string {
  const effective = postedAt ?? firstSeenAt;
  const ago = humanizeAgo(now.getTime() - effective.getTime());
  return postedAt ? `posted ${ago}` : `posted ~${ago} (est)`;
}

export interface InstantAlertInput {
  job: {
    id: string;
    title: string;
    applyUrl: string;
    source: string;
    workplaceType: string;
    locationEligibility: string;
    compMin?: number | null;
    compMax?: number | null;
    compCurrency?: string | null;
    postedAt?: Date | null;
    firstSeenAt: Date;
  };
  companyName: string;
  enrichment: {
    score: number | null;
    rationale: string | null;
    flags: Record<string, unknown>;
  };
}

export interface SlackMessage {
  text: string; // notification fallback (lock screen)
  blocks: unknown[];
}

export function buildInstantAlertBlocks(
  input: InstantAlertInput,
  options: { dashboardBaseUrl: string; now?: Date; coverLetterButton?: boolean },
): SlackMessage {
  const now = options.now ?? new Date();
  const { job, companyName, enrichment } = input;

  const scoreLabel = enrichment.score === null ? "—" : `${enrichment.score}/10`;
  const headerText = truncate(`${scoreLabel} — ${job.title} @ ${companyName}`, HEADER_LIMIT);

  const contextParts = [
    `${job.workplaceType} · ${job.locationEligibility.replace(/_/g, " ")}`,
    formatComp(job.compMin, job.compMax, job.compCurrency),
    job.source,
    // Freshness, front and centre: best estimate of when the role went live.
    postedAgoLabel(job.postedAt, job.firstSeenAt, now),
    `seen ${minutesSince(job.firstSeenAt, now)}m ago`,
  ].filter(Boolean) as string[];

  const blocks: unknown[] = [
    { type: "header", text: { type: "plain_text", text: headerText, emoji: false } },
    {
      type: "context",
      elements: [{ type: "mrkdwn", text: truncate(contextParts.join("  ·  "), SECTION_LIMIT) }],
    },
  ];

  if (enrichment.rationale) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: truncate(enrichment.rationale, SECTION_LIMIT) },
    });
  } else {
    const reason = enrichment.flags.cap_exceeded
      ? "daily enrichment cap reached — unscored"
      : enrichment.flags.enrichment_failed
        ? "enrichment failed — unscored"
        : "no rationale available";
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: `_${reason}_` }],
    });
  }

  const buttons: unknown[] = [
    {
      type: "button",
      text: { type: "plain_text", text: "Apply", emoji: false },
      url: job.applyUrl,
      style: "primary",
    },
  ];
  // Jump to the Letter Workspace to author a cover letter for this job.
  buttons.push({
    type: "button",
    text: { type: "plain_text", text: "Draft letter", emoji: false },
    url: `${options.dashboardBaseUrl}/letters?job=${job.id}`,
  });
  if (options.coverLetterButton) {
    // Interactive Slack cover-letter entry (V5 §5.4 step 1) — rendered ONLY when
    // the toggle is on AND the bot-token path is active (gated by the caller).
    // Clicking it opens a thread and drafts in-Slack via /api/slack/interactions.
    buttons.push({
      type: "button",
      text: { type: "plain_text", text: "Cover letter", emoji: false },
      action_id: "letter_start",
      value: job.id,
    });
  }
  buttons.push({
    type: "button",
    text: { type: "plain_text", text: "Open in Peregrine", emoji: false },
    url: `${options.dashboardBaseUrl}/jobs/${job.id}`,
  });
  blocks.push({ type: "actions", elements: buttons });

  return { text: headerText, blocks };
}

export interface DigestItem {
  jobId: string;
  title: string;
  companyName: string;
  score: number | null;
  locationEligibility: string;
  applyUrl: string;
  postedAt?: Date | null;
  firstSeenAt?: Date | null;
}

export function buildDigestBlocks(
  items: DigestItem[],
  options: { dashboardBaseUrl: string; timezone: string; now?: Date },
): SlackMessage {
  const now = options.now ?? new Date();
  // Digest now ships on a frequent intraday cadence (every ~30m in-window), so
  // the header carries a time, not just a date — otherwise same-day digests
  // would be indistinguishable at a glance.
  const dateLabel = new Intl.DateTimeFormat("en-US", {
    timeZone: options.timezone,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(now);

  // Score descending; unscored (cap/failure) last.
  const sorted = [...items].sort((a, b) => (b.score ?? -1) - (a.score ?? -1));

  const lines = sorted.map((item) => {
    const score = item.score === null ? "—" : `${item.score}`;
    const jobUrl = `${options.dashboardBaseUrl}/jobs/${item.jobId}`;
    // Freshness token, when we have the timestamps (DESIGN-V2 §5.6 visibility).
    const posted = item.firstSeenAt
      ? ` · ${postedAgoLabel(item.postedAt, item.firstSeenAt, now)}`
      : "";
    return `*${score}*  <${jobUrl}|${truncate(item.title, 80)}> @ ${item.companyName} · ${item.locationEligibility.replace(/_/g, " ")}${posted} · <${item.applyUrl}|apply>`;
  });

  const headerText = truncate(`Digest — ${sorted.length} role${sorted.length === 1 ? "" : "s"} · ${dateLabel}`, HEADER_LIMIT);
  const blocks: unknown[] = [
    { type: "header", text: { type: "plain_text", text: headerText, emoji: false } },
  ];
  // Slack section text ≤3000 chars — chunk lines into multiple sections.
  let chunk: string[] = [];
  for (const line of lines) {
    if ([...chunk, line].join("\n").length > SECTION_LIMIT) {
      blocks.push({ type: "section", text: { type: "mrkdwn", text: chunk.join("\n") } });
      chunk = [];
    }
    chunk.push(line);
  }
  if (chunk.length > 0) {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: chunk.join("\n") } });
  }

  return { text: headerText, blocks };
}
