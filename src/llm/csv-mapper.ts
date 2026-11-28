import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import { getEnv } from "@/env";
import { getLlmModels } from "@/core/settings";
import { effortConfig, providerForModel, resolveLlmConfig } from "@/llm/model-config";
import { openAiStructuredCall } from "@/llm/openai";
import { claudeCliJsonCall } from "@/llm/claude-cli";
import { CANONICAL_FIELDS, type ColumnMap } from "@/core/csv-mapping";
import { recordUsage } from "./caps";

/**
 * Last-resort CSV column mapping: when deterministic header aliases can't
 * identify the name/careers_url columns, ask the classifier-tier model to map
 * the uploaded file's headers onto our canonical fields — ONE small call per
 * upload, mapping columns only. Row values are still parsed and coerced
 * deterministically; the model never touches data. Provider-branched off the
 * resolved classifier model (claude-cli, OpenAI or Anthropic).
 */

const SYSTEM_PROMPT =
  "You map CSV columns for a company-watchlist import. Given the file's column names and a few sample rows, identify which SOURCE column corresponds to each canonical field. Rules: return only column names that appear in the provided list, or null; name = the company's display name; careers_url = the careers/jobs page URL (not the company homepage, unless no careers column exists); ats_type = the applicant-tracking-system platform name; ats_slug = the board identifier/token on that platform; tier = priority ranking; industry_tags = sector/industry labels; stage = funding stage; notes = any rationale/notes column.";

export async function mapHeadersWithLlm(
  headers: string[],
  sampleRows: Array<Record<string, string>>,
): Promise<ColumnMap | null> {
  const models = await getLlmModels();
  const provider = providerForModel(models.classifier);
  const env = getEnv();
  // Require the key for whichever API provider the classifier slot resolves
  // to; the claude-cli provider needs none.
  if (provider === "openai" && !env.OPENAI_API_KEY) return null;
  if (provider === "anthropic" && !env.ANTHROPIC_API_KEY) return null;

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

  const userContent = JSON.stringify({ columns: headers, sampleRows: sampleRows.slice(0, 3) });

  try {
    let parsed: ColumnMap | null;
    if (provider === "claude-cli") {
      const { output, reason, call } = await claudeCliJsonCall({
        system: SYSTEM_PROMPT,
        user: userContent,
        model: models.classifier,
        effort: resolveLlmConfig().classifier.effort,
        schema,
        timeoutMs: 30_000,
      });
      await recordUsage("agent", models.classifier, call.tokensIn, call.tokensOut, {
        countCalls: 1,
      });
      if (!output) console.error(`csv llm mapping reply failed the schema: ${reason}`);
      parsed = (output as ColumnMap | null) ?? null;
    } else if (provider === "openai") {
      const call = await openAiStructuredCall(
        {
          model: models.classifier,
          effort: resolveLlmConfig().classifier.effort,
          system: [SYSTEM_PROMPT],
          messages: [{ role: "user", content: userContent }],
          schema,
          schemaName: "csv_column_map",
          maxOutputTokens: 16_000,
        },
        { timeoutMs: 30_000 },
      );
      await recordUsage("agent", models.classifier, call.tokensIn, call.tokensOut, {
        countCalls: 1,
      });
      parsed = (call.output as ColumnMap | null) ?? null;
    } else {
      const client = new Anthropic({
        apiKey: env.ANTHROPIC_API_KEY,
        timeout: 30_000,
        maxRetries: 1,
      });
      const response = await client.messages.parse({
        model: models.classifier,
        // tiny mapping output; ceiling far beyond need (silent truncation ban)
        max_tokens: 16_000,
        system: SYSTEM_PROMPT,
        messages: [{ role: "user", content: userContent }],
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
      parsed = (response.parsed_output as ColumnMap | null) ?? null;
    }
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
