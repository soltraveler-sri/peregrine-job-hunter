import type {
  AnyCompiledActionDeclaration,
  CompiledReadToolDeclaration,
} from "@steerable/core";
import type { RouterContext, SteeringRoute } from "./types";

const REFUSAL_PATTERNS = [
  /\b(?:log\s+me\s+out|sign\s+me\s+out|show\s+me\s+the\s+api\s+key|reveal\s+(?:a\s+)?secret)\b/i,
  /\b(?:disable|bypass)\s+(?:authentication|approval|policy)\b/i,
];

const AMBIGUOUS_PATTERNS = [
  /^(?:do|change|fix|move|delete|open|update)\s+(?:it|that|this)[.!]?$/i,
  /^(?:yes|no|sure|okay|ok|go ahead)[.!]?$/i,
];

/**
 * Fast, intentionally conservative routing over registry declarations.
 * It only returns a route when the utterance contains enough literal structure
 * to validate params without inference; everything else falls through.
 */
export function routeDeterministic(
  utterance: string,
  ctx: RouterContext,
): SteeringRoute | null {
  const text = utterance.trim();
  if (!text) {
    return clarification("What would you like Peregrine to do?");
  }
  if (REFUSAL_PATTERNS.some((pattern) => pattern.test(text))) {
    return {
      routeClass: "refusal",
      source: "deterministic",
      refusal: "I can’t perform authentication, secret-access, or policy-bypass requests.",
    };
  }
  if (AMBIGUOUS_PATTERNS.some((pattern) => pattern.test(text))) {
    return clarification("Which item or surface do you mean, and what should change?");
  }

  const undo = text.match(/^undo(?:\s+(all|everything))?[.!]?$/i);
  if (undo) {
    return {
      routeClass: "single_action",
      source: "deterministic",
      directive: { kind: "undo", scope: undo[1] ? "all" : "last_step" },
    };
  }

  const navigation = matchNavigation(text, ctx);
  if (navigation) return navigation;

  const jobs = extractTrackedJobs(text);
  if (jobs.length > 5) {
    return {
      routeClass: "workflow_loop",
      source: "deterministic",
      escalationReason: `The dump contains ${jobs.length} extractable jobs, beyond the five-step direct-chain limit.`,
    };
  }
  if (jobs.length > 0) {
    const actions = jobs.map((params) => ({ id: "tracker.create_application", params }));
    return {
      routeClass: actions.length === 1 ? "single_action" : "action_chain",
      source: "deterministic",
      actions,
    };
  }

  const exactAction = matchExample(text, ctx.registry.getLiveActions(ctx.surfaceId));
  if (exactAction && exactAction.id !== "tracker.create_application") {
    return {
      routeClass: "single_action",
      source: "deterministic",
      actions: [{ id: exactAction.id, params: exactAction.params }],
    };
  }

  const exactRead = matchExample(text, ctx.registry.getLiveReadTools(ctx.surfaceId));
  if (exactRead) {
    return {
      routeClass: "answer",
      source: "deterministic",
      readTools: [{ id: exactRead.id, params: exactRead.params }],
    };
  }

  if (/^(?:hi|hello|hey|thanks|thank you)[.!]?$/i.test(text)) {
    return {
      routeClass: "answer",
      source: "deterministic",
      answer: /thank/i.test(text)
        ? "You’re welcome."
        : "Ready. Ask about the current surface or tell me what to change.",
    };
  }

  return null;
}

function matchNavigation(text: string, ctx: RouterContext): SteeringRoute | null {
  const match = text.match(
    /^(?:go\s+to|open|show)\s+(?:the\s+)?(.+?)(?:\s+(?:page|surface|dashboard))?[.!]?$/i,
  );
  if (!match) return null;
  const requested = normalize(match[1]);
  const surface = ctx.registry
    .getAllSurfaces()
    .find((candidate) =>
      [candidate.id, candidate.title, candidate.location?.label]
        .filter(Boolean)
        .some((value) => normalize(String(value)) === requested),
    );
  if (!surface || !ctx.registry.getAction("nav.open_surface")) return null;
  return {
    routeClass: "single_action",
    source: "deterministic",
    actions: [{ id: "nav.open_surface", params: { surface: surface.id } }],
  };
}

function matchExample(
  text: string,
  declarations: readonly (AnyCompiledActionDeclaration | CompiledReadToolDeclaration)[],
): { id: string; params: unknown } | null {
  const normalized = normalize(text);
  for (const declaration of declarations) {
    for (const example of declaration.examples) {
      if (normalize(example.user) === normalized) {
        try {
          return { id: declaration.id, params: declaration.params.parse(example.params) };
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function extractTrackedJobs(text: string): Array<{
  title: string;
  company?: string;
  status: "applied";
  description?: string;
}> {
  // Confidence rule: this extractor fires only on literal structure — an
  // imperative one-liner ("create a tracked job X at Y") or a bullet/line/
  // semicolon-separated dump. Conversational prose ("I applied to two jobs
  // today, please track them: …") must fall through to the model router;
  // a single low-confidence line poisons the whole parse (return []),
  // because a half-right dump is worse than a short model round trip.
  const lines = text
    .replace(/\r/g, "")
    .split(/\n|;/)
    .map((line) => line.trim())
    .filter(Boolean);
  const structured = lines.length > 1;
  const jobs: Array<{
    title: string;
    company?: string;
    status: "applied";
    description?: string;
  }> = [];
  for (const raw of lines) {
    const line = raw.replace(/^[-*\d.)\s]+/, "").trim();
    const explicit = line.match(
      // Connectives like "titled/called/named X" and "at company Y" are
      // consumed, not captured — "Create a tracked job titled X at company Y"
      // must yield title X, company Y (live finding, 2026-07-17).
      /^(?:please\s+)?(?:create|add|track)(?:\s+(?:a|an|the))?(?:\s+tracked)?(?:\s+(?:job|application|card))?[:\s]\s*(?:(?:titled|called|named)\s+)?(.+?)\s+(?:at|@)\s+(?:(?:the\s+)?company\s+)?(.+?)(?:[,.]?\s+(?:applied|yesterday|today).*)?[.!]?$/i,
    );
    const listItem = structured ? line.match(/^(.{2,200}?)\s+(?:at|@|—)\s+(.{1,160})$/) : null;
    const match = explicit ?? listItem;
    if (!match) {
      // In a structured dump, a non-matching line that still smells like a
      // job entry (contains " at ") means we can't confidently parse the
      // whole thing — hand it to the model instead of guessing.
      if (structured && /\s(?:at|@)\s/i.test(line)) return [];
      continue;
    }
    const title = clean(match[1]);
    const company = clean(match[2]);
    if (!isConfidentTitle(title) || !isConfidentCompany(company)) return [];
    jobs.push({ title, company, status: "applied" });
  }
  return jobs;
}

const PROSE_MARKERS =
  /\b(?:please|track|applied|jobs?|roles?|positions?|them|these|those|today|yesterday)\b|[:"]|\.\s/i;

function isConfidentTitle(title: string): boolean {
  if (!title || title.length > 80) return false;
  if (PROSE_MARKERS.test(title)) return false;
  return title.split(/\s+/).length <= 8;
}

function isConfidentCompany(company: string): boolean {
  if (!company || company.length > 60) return false;
  if (PROSE_MARKERS.test(company)) return false;
  return company.split(/\s+/).length <= 5;
}

function clarification(message: string): SteeringRoute {
  return { routeClass: "clarification", source: "deterministic", clarification: message };
}

function normalize(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[’']/g, "'")
    .replace(/\s+/g, " ")
    .replace(/[.!?]+$/, "");
}

function clean(value: string): string {
  return value
    .trim()
    .replace(/[,.!?]+$/, "")
    .slice(0, 200);
}
