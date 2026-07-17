import { z } from "zod";
import type { StrictSchema } from "@steerable/core";

/** Bridges strict Zod objects to the vendored runtime's portable schema seam. */
export function strictZodSchema<Output>(schema: z.ZodType<Output>): StrictSchema<Output> {
  return {
    parse(input: unknown): Output {
      return schema.parse(input);
    },
    jsonSchema: z.toJSONSchema(schema),
  };
}

export const emptyObjectSchema = strictZodSchema(z.object({}).strict());
