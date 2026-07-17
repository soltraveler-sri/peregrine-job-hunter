import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import { getEnv } from "@/env";
import { getLlmModels } from "@/core/settings";
import { effortConfig, resolveLlmConfig } from "@/llm/model-config";
import { CANONICAL_FIELDS, type ColumnMap } from "@/core/csv-mapping";
import { recordUsage } from "./caps";

/**
 * Last-resort CSV column mapping (operator-sanctioned): when deterministic
 * header aliases can't identify the name/careers_url columns, ask Haiku to
 * map the operator's headers onto our canonical fields — ONE small call per
 * upload, mapping columns only. Row values are still parsed and coerced
 * deterministically; the model never touches data.
 */

export async function mapHeadersWithLlm(
  headers: string[],
  sampleRows: Array<Record<string, string>>,
): Promise<ColumnMap | null> {
  if (!getEnv().ANTHROPIC_API_KEY) return null;

  const schema = z.object(
    Object.fromEntries(
      CANONICAL_FIELDS.map((field) => [
        field,
        z
          .union([z.string(), z.null()])
          .describe(`source column name holding ${field}, or null if absent`),
      ]),
    ) as Record<(typeof CANONICAL_FIELDS)[number], z.ZodUnion<[z.ZodString, z.ZodNull]>>,
  );

  const client = new Anthropic({
    apiKey: getEnv().ANTHROPIC_API_KEY,
    timeout: 30_000,
    maxRetries: 1,
  });
  const models = await getLlmModels();

  try {
    const response = await client.messages.parse({
      model: models.classifier,
      // tiny mapping output; ceiling far beyond need (silent truncation ban)
      max_tokens: 16_000,
      system:
        "You map CSV columns for a company-watchlist import. Given the file's column names and a few sample rows, identify which SOURCE column corresponds to each canonical field. Rules: return only column names that appear in the provided list, or null; name = the company's display name; careers_url = the careers/jobs page URL (not the company homepage, unless no careers column exists); ats_type = the applicant-tracking-system platform name; ats_slug = the board identifier/token on that platform; tier = priority ranking; industry_tags = sector/industry labels; stage = funding stage; notes = any rationale/notes column.",
      messages: [
        {
          role: "user",
          content: JSON.stringify({ columns: headers, sampleRows: sampleRows.slice(0, 3) }),
        },
      ],
      output_config: {
        ...effortConfig(resolveLlmConfig().classifier),
        format: zodOutputFormat(schema),
      },
    });
    await recordUsage(
      "agent",
      models.classifier,
      response.usage.input_tokens,
      response.usage.output_tokens,
      { countCalls: 1 },
    );
    const parsed = response.parsed_output as ColumnMap | null;
    if (!parsed) return null;
    // Only accept source headers that actually exist.
    const valid = new Set(headers);
    const map = Object.fromEntries(
      CANONICAL_FIELDS.map((field) => [
        field,
        parsed[field] && valid.has(parsed[field]!) ? parsed[field] : null,
      ]),
    ) as ColumnMap;
    return map.name && map.careers_url ? map : null;
  } catch (error) {
    console.error(
      `csv llm mapping failed (falling back to invalid-rows report): ${error instanceof Error ? error.message : error}`,
    );
    return null;
  }
}
