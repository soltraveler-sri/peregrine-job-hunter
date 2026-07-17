/**
 * Letter Workspace context assembly + letter extraction (V5 §4.3).
 *
 * Pure and DB-free so it is fully unit-testable: the caller loads the library,
 * instructions, and job, and passes primitives here. Two responsibilities:
 *   1. `assembleContext` — build the ordered system blocks (stable prefix first
 *      so a provider prompt-cache can hold them across a conversation's turns),
 *      applying per-kind token budgets with LOUD truncation (repo LLM policy).
 *   2. `extractLetter` — pull the complete letter out of an assistant turn's
 *      ⟦LETTER⟧ … ⟦/LETTER⟧ markers, leaving commentary outside.
 */

export const LETTER_OPEN = "⟦LETTER⟧";
export const LETTER_CLOSE = "⟦/LETTER⟧";

/**
 * The constant base author prompt (§4.3 item 1). Kept in-repo as a string
 * constant rather than a file read (serverless has no reliable fs).
 */
export const BASE_AUTHOR_PROMPT = [
  "You are the user's cover-letter writing collaborator. Write original copy in THEIR",
  "voice, grounded ONLY in their materials below — never invent employers, dates, or",
  "metrics. When you produce or revise the letter, output the COMPLETE letter wrapped in",
  `${LETTER_OPEN} … ${LETTER_CLOSE} and keep any commentary OUTSIDE those markers.`,
  "One letter per turn.",
].join(" ");

// Per-kind token budgets and the overall doc ceiling (§4.3). Large-context
// models make these generous, but the ceiling is real: the per-kind budgets
// sum to 34k, safely under the 40k backstop.
export const DOC_BUDGET_TOKENS = {
  style_guide: 6000,
  exemplars: 12000,
  resume_portfolio: 16000,
} as const;
export const OVERALL_DOC_CEILING_TOKENS = 40000;

/** Job description reuses the enrichment 6k-char strip budget (enrich.ts:92). */
export const JOB_DESCRIPTION_CHAR_BUDGET = 6000;

export interface ContextDocument {
  kind: "resume" | "cover_letter_example" | "portfolio" | "style_guide" | "other";
  name: string;
  extractedText: string;
}

export interface ContextJob {
  title: string;
  companyName: string;
  companyTier?: string | null;
  companyStage?: string | null;
  companyTags?: string[];
  workplaceType?: string | null;
  locationEligibility?: string | null;
  compLabel?: string | null;
  /** Already stripped of HTML and sliced by the caller. */
  descriptionText: string;
}

export interface AssembleContextInput {
  instructions: string;
  documents: ContextDocument[];
  job: ContextJob;
  operatorProfile?: string | null;
}

export interface AssembledContext {
  /** Ordered system blocks for streamChat (stable prefix first). */
  systemBlocks: string[];
  /** Human-facing truncation notes for the library UI ("context truncated"). */
  warnings: string[];
}

interface BudgetedGroup {
  text: string;
  warnings: string[];
}

/**
 * Concatenate a document group under a token budget, truncating attributable to
 * the doc that overflowed. `head_tail` keeps the opening AND closing of the
 * first overflowing doc (a resume's most load-bearing parts); everything else
 * truncates head-only. Every truncation is `console.warn`ed — never silent.
 */
function budgetGroup(
  docs: ContextDocument[],
  tokenBudget: number,
  mode: "head" | "head_tail",
): BudgetedGroup {
  const charBudget = tokenBudget * 4;
  const parts: string[] = [];
  const warnings: string[] = [];
  let used = 0;
  for (const doc of docs) {
    const remaining = charBudget - used;
    if (remaining <= 0) {
      const note = `omitted "${doc.name}" (${doc.extractedText.length} chars) — over the ${tokenBudget}-token budget`;
      warnings.push(note);
      console.warn(`letter-context: ${note}`);
      continue;
    }
    const body = doc.extractedText;
    if (body.length <= remaining) {
      parts.push(`### ${doc.name}\n${body}`);
      used += body.length;
      continue;
    }
    // This doc overflows the remaining budget — truncate it.
    const cut = body.length - remaining;
    let kept: string;
    if (mode === "head_tail") {
      const head = Math.ceil(remaining * 0.7);
      const tail = remaining - head;
      kept = `${body.slice(0, head)}\n…\n${body.slice(body.length - tail)}`;
    } else {
      kept = body.slice(0, remaining);
    }
    const note = `truncated ${cut} chars of "${doc.name}"`;
    parts.push(`### ${doc.name}\n${kept}\n…[${note}]`);
    used += remaining;
    warnings.push(note);
    console.warn(`letter-context: ${note}`);
  }
  return { text: parts.join("\n\n"), warnings };
}

function formatJobBlock(job: ContextJob): string {
  const lines = [
    "CONNECTED JOB — write the letter for this specific role:",
    `Title: ${job.title}`,
    `Company: ${job.companyName}${job.companyTier ? ` (tier ${job.companyTier})` : ""}${
      job.companyStage ? ` · ${job.companyStage}` : ""
    }`,
  ];
  if (job.companyTags && job.companyTags.length > 0) {
    lines.push(`Company tags: ${job.companyTags.join(", ")}`);
  }
  if (job.workplaceType) lines.push(`Workplace: ${job.workplaceType}`);
  if (job.locationEligibility) lines.push(`Eligibility: ${job.locationEligibility}`);
  if (job.compLabel) lines.push(`Comp: ${job.compLabel}`);
  lines.push(
    "",
    "Job description:",
    job.descriptionText.slice(0, JOB_DESCRIPTION_CHAR_BUDGET),
  );
  return lines.join("\n");
}

export function assembleContext(input: AssembleContextInput): AssembledContext {
  const blocks: string[] = [BASE_AUTHOR_PROMPT];
  const warnings: string[] = [];

  const instructions = input.instructions.trim();
  if (instructions) {
    blocks.push(`USER'S CUSTOM INSTRUCTIONS (highest priority — follow exactly):\n${instructions}`);
  }

  const byKind = (kinds: ContextDocument["kind"][]) =>
    input.documents.filter((doc) => kinds.includes(doc.kind) && doc.extractedText.trim());

  const styleGuides = byKind(["style_guide"]);
  if (styleGuides.length > 0) {
    const group = budgetGroup(styleGuides, DOC_BUDGET_TOKENS.style_guide, "head");
    if (group.text) blocks.push(`STYLE GUIDE — write in this voice:\n${group.text}`);
    warnings.push(...group.warnings);
  }

  const exemplars = byKind(["cover_letter_example"]);
  if (exemplars.length > 0) {
    const group = budgetGroup(exemplars, DOC_BUDGET_TOKENS.exemplars, "head");
    if (group.text) {
      blocks.push(`EXEMPLAR LETTERS — match this quality, do NOT copy verbatim:\n${group.text}`);
    }
    warnings.push(...group.warnings);
  }

  const resumePortfolio = byKind(["resume", "portfolio", "other"]);
  if (resumePortfolio.length > 0) {
    const group = budgetGroup(
      resumePortfolio,
      DOC_BUDGET_TOKENS.resume_portfolio,
      "head_tail",
    );
    if (group.text) {
      blocks.push(`RESUME & PORTFOLIO — the ONLY source of facts, roles, and metrics:\n${group.text}`);
    }
    warnings.push(...group.warnings);
  }

  const profile = input.operatorProfile?.trim();
  if (profile) {
    blocks.push(`ADDITIONAL CANDIDATE BACKGROUND:\n${profile}`);
  }

  blocks.push(formatJobBlock(input.job));

  return { systemBlocks: blocks, warnings };
}

export interface ExtractedLetter {
  /** The complete letter between the last matched marker pair, or null. */
  letter: string | null;
  /** Everything outside the letter markers (the chat commentary). */
  commentary: string;
}

/**
 * Extract the letter from an assistant turn. Uses the LAST complete ⟦LETTER⟧…
 * ⟦/LETTER⟧ pair (a turn should produce one; the last is the freshest if a
 * model emits several). A lone unmatched open marker (a truncated turn) yields
 * `letter: null` so the caller falls back to the "Use as draft" affordance
 * (§5 open-question 5) rather than attaching a half-written letter.
 */
export function extractLetter(text: string): ExtractedLetter {
  const open = escapeRegExp(LETTER_OPEN);
  const close = escapeRegExp(LETTER_CLOSE);
  const pattern = new RegExp(`${open}([\\s\\S]*?)${close}`, "g");
  const matches = [...text.matchAll(pattern)];
  if (matches.length === 0) {
    return { letter: null, commentary: text.trim() };
  }
  const last = matches[matches.length - 1];
  const letter = last[1].trim();
  // Commentary = the turn with EVERY letter block removed, whitespace-collapsed.
  const commentary = text
    .replace(pattern, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { letter: letter || null, commentary };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
