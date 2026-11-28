import { sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import { llmUsage, type LLM_USAGE_KINDS } from "@/db/schema";
import { getLlmCaps } from "@/core/settings";

/**
 * Weekly LLM cost ceilings (docs/history/DESIGN.md §2.5), DB-backed so they survive
 * serverless cold starts. Consumption is a single conditional upsert —
 * race-safe under concurrent poll invocations.
 *
 * The ledger is keyed by the WEEK-START date (UTC, Monday) instead of the
 * calendar day, so one row per (week, kind) holds the running count, tokens,
 * and cost. The cap is a weekly pool: weekend savings roll into the workweek.
 */

export type LlmUsageKind = (typeof LLM_USAGE_KINDS)[number];

/** Monday (UTC) of the current ISO week, as YYYY-MM-DD — the usage-ledger key. */
export function weekStartUtc(now: Date = new Date()): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const mondayOffset = (d.getUTCDay() + 6) % 7; // 0=Sun..6=Sat → days since Monday
  d.setUTCDate(d.getUTCDate() - mondayOffset);
  return d.toISOString().slice(0, 10);
}

export interface ConsumeResult {
  allowed: boolean;
  used: number;
  cap: number;
}

/** Atomically consume one call against the weekly cap for `kind`. */
export async function tryConsume(kind: LlmUsageKind): Promise<ConsumeResult> {
  const caps = await getLlmCaps();
  const cap =
    kind === "classifier"
      ? caps.classifierWeekly
      : kind === "agent"
        ? caps.agentWeekly
        : caps.enrichmentWeekly;
  const db = getDb();
  const day = weekStartUtc();

  const rows = await db.execute(sql`
    insert into ${llmUsage} (day, kind, count)
    values (${day}, ${kind}, 1)
    on conflict (day, kind) do update
      set count = ${llmUsage}.count + 1
      where ${llmUsage}.count < ${cap}
    returning count
  `);

  const returned = rows.rows as Array<{ count: number }>;
  if (returned.length === 0) {
    return { allowed: false, used: cap, cap };
  }
  return { allowed: true, used: returned[0].count, cap };
}

// ---------------------------------------------------------------------------
// Cost accounting
// ---------------------------------------------------------------------------

/**
 * Per-MTok pricing (input, output) in USD. Matched by model-id prefix so
 * dated variants resolve; unknown models fall back to the most expensive
 * known tier (overestimating beats silently undercounting).
 */
const PRICING_PER_MTOK: Array<{
  prefix: string;
  inUsd: number;
  outUsd: number;
  /** false = rate is a provisional estimate, not verified against the provider. */
  confirmed?: boolean;
}> = [
  // Calls through the local Claude Code CLI run on the user's subscription,
  // which is not billed per token: the ledger records their tokens and calls
  // at $0. Listed first so the prefix wins over every model-id row.
  { prefix: "claude-cli:", inUsd: 0, outUsd: 0, confirmed: true },
  // Haiku 5.5, verified 2026-10-09; use the >100k rates conservatively
  // because this ledger has no total-context argument (cache is separate).
  { prefix: "claude-haiku-5-5", inUsd: 0.5, outUsd: 2.5, confirmed: true },
  { prefix: "claude-haiku-4-5", inUsd: 1, outUsd: 5, confirmed: true },
  { prefix: "claude-sonnet-4-6", inUsd: 3, outUsd: 15, confirmed: true },
  // Sonnet 5.5 list rates, read 2026-10-06. Before the Sonnet 5 row: the
  // table matches by prefix and takes the first hit.
  { prefix: "claude-sonnet-5-5", inUsd: 2, outUsd: 10, confirmed: true },
  // Sonnet 5 sticker rates (intro pricing through 2026-08-31 is lower;
  // overestimating beats silently undercounting).
  { prefix: "claude-sonnet-5", inUsd: 3, outUsd: 15, confirmed: true },
  // Opus 5.5 list price, verified 2026-10-19; specific prefix must win.
  { prefix: "claude-opus-5-5", inUsd: 4, outUsd: 20, confirmed: true },
  { prefix: "claude-opus", inUsd: 5, outUsd: 25, confirmed: true },
  // OpenAI list pricing per MTok (input, output), short context, standard
  // tier, read from developers.openai.com/api/docs/pricing on 2026-09-23.
  // The GPT-6 launch cut the GPT-5.6 rates, which were $1/$6 (luna) and
  // $2.50/$15 (terra) when first recorded here in 2026-07.
  { prefix: "gpt-6-luna", inUsd: 0.1, outUsd: 0.5, confirmed: true },
  { prefix: "gpt-6-sol", inUsd: 2, outUsd: 10, confirmed: true },
  // GPT-6.1 Sol: same list rates as GPT-6 Sol (read 2026-10-06).
  { prefix: "gpt-6.1-sol", inUsd: 2, outUsd: 10, confirmed: true },
  { prefix: "gpt-5.6-luna", inUsd: 0.2, outUsd: 1.2, confirmed: true },
  { prefix: "gpt-5.6-terra", inUsd: 2, outUsd: 12, confirmed: true },
];
const FALLBACK_PRICING = { inUsd: 5, outUsd: 25 };

/**
 * Whether a model's cost rate is verified. False when the model has no table
 * entry (fallback-priced) OR its entry is flagged provisional. Cost reporting
 * uses this to mark figures "estimated" rather than presenting them as final.
 */
export function isPricingConfirmed(model: string): boolean {
  return PRICING_PER_MTOK.some((p) => model.startsWith(p.prefix) && p.confirmed === true);
}

export function estimateCostMicroUsd(
  model: string,
  tokensIn: number,
  tokensOut: number,
): number {
  const pricing =
    PRICING_PER_MTOK.find((p) => model.startsWith(p.prefix)) ?? FALLBACK_PRICING;
  // micro-USD: tokens * (USD per MTok) = microUSD per token * tokens.
  return Math.round(tokensIn * pricing.inUsd + tokensOut * pricing.outUsd);
}

/**
 * Accumulate tokens + estimated cost on the daily ledger. Called after
 * every real API call (classifier, enrichment, operator agent) with the
 * model that actually ran. Never throws — accounting must not break the
 * pipeline.
 */
export async function recordUsage(
  kind: LlmUsageKind,
  model: string,
  tokensIn: number,
  tokensOut: number,
  options: { countCalls?: number; extraCostMicroUsd?: number } = {},
): Promise<void> {
  // classifier/enrichment calls are already counted by tryConsume (cap
  // accounting); uncapped kinds (agent) pass countCalls to be counted here.
  const calls = options.countCalls ?? 0;
  try {
    const db = getDb();
    const cost = estimateCostMicroUsd(model, tokensIn, tokensOut) + (options.extraCostMicroUsd ?? 0);
    await db.execute(sql`
      insert into ${llmUsage} (day, kind, count, tokens_in, tokens_out, cost_micro_usd)
      values (${weekStartUtc()}, ${kind}, ${calls}, ${tokensIn}, ${tokensOut}, ${cost})
      on conflict (day, kind) do update set
        count = ${llmUsage}.count + ${calls},
        tokens_in = ${llmUsage}.tokens_in + ${tokensIn},
        tokens_out = ${llmUsage}.tokens_out + ${tokensOut},
        cost_micro_usd = ${llmUsage}.cost_micro_usd + ${cost}
    `);
  } catch (error) {
    console.error(
      `recordUsage failed (non-fatal): ${error instanceof Error ? error.message : error}`,
    );
  }
}

export interface UsageCostRow {
  kind: LlmUsageKind;
  calls: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
}

export interface CostReport {
  thisWeek: UsageCostRow[];
  monthToDate: UsageCostRow[];
  thisWeekTotalUsd: number;
  monthTotalUsd: number;
}

export async function getCostReport(now = new Date()): Promise<CostReport> {
  const db = getDb();
  const today = now.toISOString().slice(0, 10);
  const week = weekStartUtc(now);
  const monthPrefix = `${today.slice(0, 7)}-01`;

  const aggregate = async (fromDay: string, toDay: string): Promise<UsageCostRow[]> => {
    const rows = await db.execute(sql`
      select kind, sum(count)::int as calls, sum(tokens_in)::bigint as tokens_in,
             sum(tokens_out)::bigint as tokens_out, sum(cost_micro_usd)::bigint as cost
      from ${llmUsage} where day >= ${fromDay} and day <= ${toDay}
      group by kind order by kind
    `);
    return (rows.rows as Array<Record<string, unknown>>).map((r) => ({
      kind: r.kind as LlmUsageKind,
      calls: Number(r.calls ?? 0),
      tokensIn: Number(r.tokens_in ?? 0),
      tokensOut: Number(r.tokens_out ?? 0),
      costUsd: Number(r.cost) / 1_000_000,
    }));
  };

  // Ledger rows are keyed by week-start, so "this week" is the single current
  // week row; month-to-date sums the week rows whose Monday falls in the month.
  const [thisWeek, monthToDate] = await Promise.all([
    aggregate(week, week),
    aggregate(monthPrefix, today),
  ]);
  return {
    thisWeek,
    monthToDate,
    thisWeekTotalUsd: thisWeek.reduce((s, r) => s + r.costUsd, 0),
    monthTotalUsd: monthToDate.reduce((s, r) => s + r.costUsd, 0),
  };
}

export interface UsageThisWeek {
  classifier: { used: number; cap: number; remaining: number };
  enrichment: { used: number; cap: number; remaining: number };
}

export async function getUsageThisWeek(): Promise<UsageThisWeek> {
  const caps = await getLlmCaps();
  const db = getDb();
  const day = weekStartUtc();
  const rows = await db
    .select({ kind: llmUsage.kind, count: llmUsage.count })
    .from(llmUsage)
    .where(sql`${llmUsage.day} = ${day}`);

  const used: Record<LlmUsageKind, number> = { classifier: 0, enrichment: 0, agent: 0 };
  for (const row of rows) used[row.kind] = row.count;

  return {
    classifier: {
      used: used.classifier,
      cap: caps.classifierWeekly,
      remaining: Math.max(0, caps.classifierWeekly - used.classifier),
    },
    enrichment: {
      used: used.enrichment,
      cap: caps.enrichmentWeekly,
      remaining: Math.max(0, caps.enrichmentWeekly - used.enrichment),
    },
  };
}
