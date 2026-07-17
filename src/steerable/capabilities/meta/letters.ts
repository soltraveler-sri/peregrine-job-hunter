import { z } from "zod";
import { strictZodSchema } from "./schema";
import type { FactsMeta, SurfaceMeta } from "./types";

const count = z.number().int().nonnegative();

/**
 * Letter Workspace steering facts (V5 §8 note). Facts ONLY — no letter actions
 * are declared at launch (approve is a deliberate human moment; connect_job and
 * approve_draft are recommended later). Published so the global Steering panel
 * can answer "does this job have a letter yet?".
 */
export const lettersFacts: FactsMeta = {
  id: "letters.facts",
  title: "Letter workspace context",
  description: "Bounded cover-letter workspace context.",
  surface: "letters",
  update: "material_change",
  facts: [
    {
      key: "documents.count_by_kind",
      description: "Context-library document count by kind.",
      schema: strictZodSchema(
        z
          .object({
            resume: count,
            cover_letter_example: count,
            portfolio: count,
            style_guide: count,
            other: count,
          })
          .strict(),
      ),
    },
    {
      key: "instructions.present",
      description: "Whether custom letter instructions are set.",
      schema: strictZodSchema(z.boolean()),
    },
    {
      key: "connected_job.id",
      description: "The connected job's id, or null when none is open.",
      schema: strictZodSchema(z.string().max(64).nullable()),
    },
    {
      key: "conversation.model",
      description: "The open conversation's model id, or null.",
      schema: strictZodSchema(z.string().max(64).nullable()),
    },
    {
      key: "draft.attached",
      description: "Whether a workspace draft is attached to the connected job.",
      schema: strictZodSchema(z.boolean()),
    },
  ],
};

export const lettersSurface: SurfaceMeta = {
  id: "letters",
  title: "Letters",
  description: "Cover-letter authoring workspace.",
  location: { path: "/letters", label: "Letters" },
  capabilities: ["letters.facts", "jobs.list_opportunities", "nav.open_surface"],
  promptFragment: `You are on the cover-letter Letter Workspace. Here the user keeps a small context library (resume, cover-letter examples, portfolio, style guide) and chats with a model to author an original cover letter for one connected job.

Use the facts to report the workspace state: how many context documents exist by kind, whether custom instructions are set, which job (if any) is connected, the conversation's model, and whether an approved workspace draft is attached to that job. You may list pipeline opportunities to help identify a job. You cannot write, connect, approve, or attach letters from here — those are human actions in the workspace UI; direct the user to them instead of attempting them.`,
};
