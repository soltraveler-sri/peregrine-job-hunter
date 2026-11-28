/**
 * Slack Block Kit builders (docs/history/DESIGN.md §9) — pure functions, payload in →
 * blocks out, deliberately separated from sending so the dashboard (PR-6)
 * can render previews from the same payloads.
 *
 * Degrades gracefully: missing comp, null score (cap_exceeded /
 * enrichment_failed). Header ≤150 chars, section text ≤3000 and ≤10 context
 * elements hold per message; a digest longer than Slack's 50 blocks is split
 * into several messages by `buildDigestMessages`.
 */

const HEADER_LIMIT = 150;
const SECTION_LIMIT = 2900;

function truncate(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

export function formatComp(
  compMin: number | null | undefined,
  compMax: number | null | undefined,
  currency: string | null | undefined,
  period?: string | null,
): string | null {
  if (!compMin && !compMax) return null;
  // Annual pay reads in thousands; any other period reads as posted with its
  // unit, so a $35-40 hourly rate never renders as "$0k".
  const annual = !period || period === "year";
  const fmt = (n: number) => (annual ? `${Math.round(n / 1000)}k` : `${Number(n.toFixed(2))}`);
  const unit = annual ? "" : `/${period === "hour" ? "hr" : period === "month" ? "mo" : period === "week" ? "wk" : period}`;
  const cur = currency && currency !== "USD" ? ` ${currency}` : "$";
  if (compMin && compMax && compMin !== compMax) return `${cur}${fmt(compMin)}–${fmt(compMax)}${unit}`;
  return `${cur}${fmt(compMax ?? compMin ?? 0)}${unit}`;
}

function minutesSince(from: Date, now: Date): number {
  return Math.max(0, Math.round((now.getTime() - from.getTime()) / 60_000));
}

/**
 * Visibility badge for the enrichment agency flags — surfaced alongside the
 * score so a mid-band role's agency nature is legible at a glance. Deliberately
 * NOT a filter: the flag only annotates, it never suppresses a role. `agency`
 * (confident) wins over `likely_agency` (suspected) when both somehow appear.
 */
export function agencyBadge(flags: Record<string, unknown>): string | null {
  if (flags.agency) return "🚩 agency";
  if (flags.likely_agency) return "🚩 likely agency";
  return null;
}

/**
 * True when enrichment marked a flag under any of the given keys. The flags
 * object includes model-emitted keys, so dash and underscore variants are
 * both accepted.
 */
function hasFlag(flags: Record<string, unknown>, keys: string[]): boolean {
  return keys.some((key) => Boolean(flags[key]));
}

/**
 * The track label, from the `track_label:<name>` flag the gate policy emits
 * only when more than one track is enabled. With a single track there is
 * nothing to tell apart, so no badge.
 */
export function trackLabel(flags: Record<string, unknown>): string | null {
  const key = Object.keys(flags).find((k) => k.startsWith("track_label:") && Boolean(flags[k]));
  return key ? key.slice("track_label:".length) : null;
}

/** Visibility badges rendered next to the score. They annotate; they never filter. */
export function statusBadges(flags: Record<string, unknown>): string[] {
  const badges: string[] = [];
  const track = trackLabel(flags);
  if (track) badges.push(`[${track}]`);
  // An aggregator copy of this requisition was seen first; this one is the
  // employer's own board confirming it is live.
  if (hasFlag(flags, ["confirmed_on_board"])) badges.push("✅ confirmed on board");
  if (hasFlag(flags, ["contract-or-temp"])) badges.push("⏱ contract");
  return badges;
}

/**
 * Ballpark "n ago" for the freshness field (DESIGN-V2 §5.6 visibility). Coarse
 * by design: the hour or day matters, not the minute.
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
    compPeriod?: string | null;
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
  options: { dashboardBaseUrl: string; now?: Date },
): SlackMessage {
  const now = options.now ?? new Date();
  const { job, companyName, enrichment } = input;

  const scoreLabel = enrichment.score === null ? "unscored" : `${enrichment.score}/10`;
  // With several tracks the track leads the header, so the alert reads as one
  // before anything else does, including on a lock screen.
  const track = trackLabel(enrichment.flags);
  const headerText = truncate(
    `${track ? `${track} · ` : ""}${scoreLabel} · ${job.title} @ ${companyName}`,
    HEADER_LIMIT,
  );

  const contextParts = [
    // Track and status badges, then agency visibility (never a filter).
    ...statusBadges(enrichment.flags).filter((badge) => badge !== `[${track}]`),
    agencyBadge(enrichment.flags),
    `${job.workplaceType} · ${job.locationEligibility.replace(/_/g, " ")}`,
    formatComp(job.compMin, job.compMax, job.compCurrency, job.compPeriod),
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
      ? "daily enrichment cap reached, unscored"
      : enrichment.flags.enrichment_failed
        ? "enrichment failed, unscored"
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
  /** Enrichment flags — used to surface the agency badge inline. */
  flags?: Record<string, unknown> | null;
  /** Posted compensation, when the source provided it. */
  compMin?: number | null;
  compMax?: number | null;
  compCurrency?: string | null;
  compPeriod?: string | null;
  /** The chosen track id ("none" when the posting fits no track). Null when unscored. */
  track?: string | null;
  /** The model's number before the deterministic ceiling. */
  modelScore?: number | null;
  /** The tightest ceiling that fired, so a mid-band line explains itself. */
  capReason?: string | null;
  /** Compact gate readings (pay, remote, travel, org, leadership, health). */
  gateLine?: string | null;
}

/**
 * What the gates and deterministic filters removed since the last digest.
 * Counted by reason and never listed: a filter nobody can see is a filter
 * nobody can correct, but the digest is not the place to read the rejects.
 */
export interface SuppressedSummary {
  total: number;
  byReason: Array<{ reason: string; count: number }>;
  /**
   * The deterministic outcomes that never
   * reach a model, by outcome, always shown and never folded into "other"
   * (outside the title net, awaiting a body, stale, wrong type, ineligible
   * location). Counted in `total`.
   */
  filtered?: Array<{ reason: string; count: number }>;
  /** The most frequent titles outside the net over the last week, so a missed lane shows in Slack. */
  topTitleMismatches?: Array<{ title: string; count: number }>;
}

/** At most this many reasons on the suppressed line; the rest fold into "other". */
const SUPPRESSED_REASON_LIMIT = 5;

export function buildSuppressedLine(
  suppressed: SuppressedSummary,
  dashboardBaseUrl: string,
): string | null {
  const filtered = (suppressed.filtered ?? []).filter((entry) => entry.count > 0);
  const top = suppressed.topTitleMismatches ?? [];
  if (suppressed.total === 0 && top.length === 0) return null;
  const shown = suppressed.byReason.slice(0, SUPPRESSED_REASON_LIMIT);
  const shownTotal = [...shown, ...filtered].reduce((sum, entry) => sum + entry.count, 0);
  const parts = [...filtered, ...shown].map((entry) => `${entry.count} ${truncate(entry.reason, 60)}`);
  const remainder = suppressed.total - shownTotal;
  if (remainder > 0) parts.push(`${remainder} other`);
  const outside =
    top.length > 0
      ? ` · outside the net this week: ${top.map((entry) => `${truncate(entry.title, 50)} (${entry.count})`).join(", ")}`
      : "";
  return `${suppressed.total} suppressed: ${parts.join(", ")}${outside} · <${dashboardBaseUrl}/intercepts?route=none|review>`;
}

/** What the digest needs to know about a track to group by it. */
export interface DigestTrack {
  id: string;
  name: string;
  priority: number;
  enabled: boolean;
}

export function buildDigestBlocks(
  items: DigestItem[],
  options: {
    dashboardBaseUrl: string;
    timezone: string;
    now?: Date;
    suppressed?: SuppressedSummary;
    /** Extra context lines at the foot, such as the weekly wide-net report. */
    footerLines?: string[];
    /** One line directly under the header on every digest and every part of a split one. */
    statusLine?: string;
    /**
     * The configured tracks. With more than one enabled, lines are grouped
     * under a heading per track, most important first; with one, the digest
     * is a single list.
     */
    tracks?: readonly DigestTrack[];
  },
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

  const lineFor = (item: DigestItem): string => {
    const score = item.score === null ? "unscored" : `${item.score}`;
    const jobUrl = `${options.dashboardBaseUrl}/jobs/${item.jobId}`;
    // Status and agency badges right after the score: the digest shows no
    // rationale, and mid-band roles are where this matters. The track badge is
    // left out here because the section heading already says it.
    const badges = [
      ...statusBadges(item.flags ?? {}).filter((badge) => !badge.startsWith("[")),
      agencyBadge(item.flags ?? {}),
    ].filter(Boolean);
    const badgeStr = badges.length > 0 ? ` ${badges.join(" ")}` : "";
    // Posted comp when the source provided it.
    const comp = formatComp(item.compMin, item.compMax, item.compCurrency, item.compPeriod);
    const compStr = comp ? ` · ${comp}` : "";
    // Freshness token, when the timestamps are known.
    const posted = item.firstSeenAt
      ? ` · ${postedAgoLabel(item.postedAt, item.firstSeenAt, now)}`
      : "";
    // Why this line is mid-band, in a few words: the digest carries no
    // rationale, and a capped posting should not read as a middling one.
    const capped =
      item.capReason && item.modelScore != null && item.score != null && item.score < item.modelScore
        ? ` · _capped: ${truncate(item.capReason, 48)}_`
        : "";
    const gates = item.gateLine ? `\n      _${truncate(item.gateLine, 260)}_` : "";
    return `*${score}*${badgeStr}  <${jobUrl}|${truncate(item.title, 80)}> @ ${item.companyName} · ${item.locationEligibility.replace(/_/g, " ")}${compStr}${posted}${capped} · <${item.applyUrl}|apply>${gates}`;
  };

  // One section per track, most important first, so a high-volume track can
  // never push a more important one out of sight. Postings that fit no track
  // (or a track since removed) come last.
  const enabled = (options.tracks ?? [])
    .filter((track) => track.enabled)
    .sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
  const lines: string[] = [];
  if (enabled.length > 1) {
    const known = new Set(enabled.map((track) => track.id));
    const groups = [
      ...enabled.map((track) => ({ label: track.name, items: sorted.filter((item) => item.track === track.id) })),
      { label: "Other", items: sorted.filter((item) => !item.track || !known.has(item.track)) },
    ].filter((group) => group.items.length > 0);
    for (const group of groups) {
      lines.push(`*${group.label}*`);
      lines.push(...group.items.map(lineFor));
    }
  } else {
    lines.push(...sorted.map(lineFor));
  }

  const headerText = truncate(`Digest · ${sorted.length} role${sorted.length === 1 ? "" : "s"} · ${dateLabel}`, HEADER_LIMIT);
  const blocks: unknown[] = [
    { type: "header", text: { type: "plain_text", text: headerText, emoji: false } },
    ...(options.statusLine
      ? [{ type: "section", block_id: STATUS_BLOCK_ID, text: { type: "mrkdwn", text: `_${options.statusLine}_` } }]
      : []),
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

  const suppressedLine = options.suppressed
    ? buildSuppressedLine(options.suppressed, options.dashboardBaseUrl)
    : null;
  if (suppressedLine) {
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: suppressedLine }] });
  }
  for (const line of options.footerLines ?? []) {
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: truncate(line, SECTION_LIMIT) }] });
  }

  return { text: headerText, blocks };
}

/** Slack's hard limit on blocks per message. */
export const SLACK_BLOCK_LIMIT = 50;

/** The status line's block, which repeats under the header of every part. */
const STATUS_BLOCK_ID = "digest-status";

/**
 * The digest as one or more messages, each within Slack's 50-block limit.
 * The header repeats with a part count; the footer context
 * blocks ride on the last part.
 */
export function buildDigestMessages(
  items: DigestItem[],
  options: Parameters<typeof buildDigestBlocks>[1],
): SlackMessage[] {
  const whole = buildDigestBlocks(items, options);
  const blocks = whole.blocks as Array<{ type: string; text?: { text?: string } }>;
  if (blocks.length <= SLACK_BLOCK_LIMIT) return [whole];
  const [header, ...others] = blocks;
  const status = others.filter((b) => (b as { block_id?: string }).block_id === STATUS_BLOCK_ID);
  const rest = others.filter((b) => (b as { block_id?: string }).block_id !== STATUS_BLOCK_ID);
  const footer = rest.filter((b) => b.type === "context");
  const body = rest.filter((b) => b.type !== "context");
  const perPart = SLACK_BLOCK_LIMIT - 1 - status.length;
  const parts: unknown[][] = [];
  for (let i = 0; i < body.length; i += perPart) parts.push(body.slice(i, i + perPart));
  const last = parts[parts.length - 1];
  if (last.length + footer.length <= perPart) last.push(...footer);
  else parts.push(footer);
  return parts.map((part, index) => {
    const text = truncate(`${whole.text} · part ${index + 1} of ${parts.length}`, HEADER_LIMIT);
    return {
      text,
      blocks: [{ ...header, text: { ...(header.text ?? {}), text } }, ...status, ...part],
    };
  });
}
