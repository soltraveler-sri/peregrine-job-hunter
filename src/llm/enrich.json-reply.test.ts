import { describe, expect, it } from "vitest";
import { z } from "zod";
import { parseJsonReply } from "./enrich";

/**
 * The Anthropic scorer path asks for JSON in the prompt and validates it here
 * (model comparison, 2026-10-06: the schema-enforced form rejects the gate
 * block, which has more nullable fields than it allows). What comes back is a
 * model's text, so the parser has to be forgiving about the wrapping and
 * strict about the content.
 */

const schema = z.object({ score: z.number().int().min(1).max(10), note: z.string().nullable() });

describe("a scorer's JSON reply", () => {
  it("is read whether it arrives bare, fenced, or with a sentence around it", () => {
    for (const text of [
      '{"score": 7, "note": null}',
      '```json\n{"score": 7, "note": null}\n```',
      'Here is the reading.\n{"score": 7, "note": null}\nDone.',
    ]) {
      expect(parseJsonReply(text, schema)).toEqual({ ok: true, value: { score: 7, note: null } });
    }
  });

  it("is refused, with the reason, when it is not JSON or does not fit the schema", () => {
    expect(parseJsonReply("I could not read the posting.", schema)).toEqual({ ok: false, reason: "no JSON object in the reply" });
    expect(parseJsonReply('{"score": 7, "note": null', schema)).toMatchObject({ ok: false });
    const wrong = parseJsonReply('{"score": 11, "note": null}', schema);
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) expect(wrong.reason).toMatch(/^score:/);
    const missing = parseJsonReply('{"score": 7}', schema);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toMatch(/^note:/);
  });
});
