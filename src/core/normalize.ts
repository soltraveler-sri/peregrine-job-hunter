import type {
  FilterPolicy,
  LocationEligibility,
  WorkplaceType,
} from "./types";
import { NON_US_PLACES, US_CITIES, US_STATES, US_STATE_CODES } from "./us-geo";

/**
 * Core normalization, stages 2–3 (docs/history/DESIGN.md §6). Provider-blind: operates
 * only on canonical draft fields. Deterministic rules resolve what they can;
 * the classifier fallback is injected by the caller so this module never
 * imports LLM code (replay/eval reuse, §15).
 */

// ---------------------------------------------------------------------------
// Per-location analysis
// ---------------------------------------------------------------------------

export interface LocationAnalysis {
  workplaceType: WorkplaceType;
  scope: "us" | "non_us" | "unknown";
  state: string | null;
  confidence: number;
  rule: string;
}

// "distributed" is deliberately absent: it would match "team distributed
// across nine offices with quarterly travel", which is a multi-hub
// arrangement, not a remote one.
const REMOTE_PATTERN = /\bremote\b|\banywhere\b|work from home/;
const HYBRID_PATTERN = /\bhybrid\b/;
const ONSITE_PATTERN = /\bin[- ]office\b|\bon[- ]site\b|\bonsite\b/;
// "north america" and "americas" are deliberately absent: North America
// includes Canada and Mexico, and such an alternation also matches a bare
// "America", so "Latin America" would read as a US signal.
const US_PATTERN = /\b(?:us|usa|u\.s\.a?\.?|united states)\b/;

function findStateCode(original: string): string | null {
  // Uppercase two-letter codes in state position: "Austin, TX", "(NY)", "TX".
  const matches = original.matchAll(/(?:^|[\s,([/])([A-Z]{2})(?=$|[\s,)\]/.])/g);
  for (const match of matches) {
    if (US_STATE_CODES.has(match[1])) return match[1];
  }
  return null;
}

// Longest names first so "washington, d.c." resolves to DC before the bare
// "washington" → WA match fires.
const STATE_NAME_ENTRIES = Object.entries(US_STATES).sort(
  (a, b) => b[0].length - a[0].length,
);

function findStateName(lower: string): string | null {
  for (const [name, code] of STATE_NAME_ENTRIES) {
    // No trailing \b — names ending in "." ("washington, d.c.") never match
    // a word boundary at end-of-string; a not-alphanumeric lookahead works.
    const pattern = new RegExp(`\\b${name.replace(/[.,]/g, "\\$&")}(?![a-z0-9])`);
    if (pattern.test(lower)) return code;
  }
  return null;
}

function findCity(lower: string): string | null {
  const segments = lower
    .split(/[,;/()•·–—-]/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const segment of segments) {
    if (US_CITIES[segment]) return US_CITIES[segment];
  }
  return null;
}

const NON_US_SUBSTRING_PATTERNS = [...NON_US_PLACES]
  .filter((place) => place.length >= 4)
  .map((place) => new RegExp(`\\b${place.replace(/[.\s]/g, "\\$&")}\\b`));

function hasNonUsPlace(lower: string): boolean {
  const segments = lower
    .split(/[,;/()•·–—-]/)
    .map((s) => s.trim())
    .filter(Boolean);
  // Exact segment match catches short entries ("uk") without false hits
  // inside words; word-bounded substring match catches compounds like
  // "United Kingdom Locations".
  if (segments.some((segment) => NON_US_PLACES.has(segment))) return true;
  return NON_US_SUBSTRING_PATTERNS.some((pattern) => pattern.test(lower));
}

export function analyzeLocation(location: string): LocationAnalysis {
  const original = location.trim();
  const lower = original.toLowerCase();

  let workplaceType: WorkplaceType = "unknown";
  let rule = "none";
  if (HYBRID_PATTERN.test(lower)) {
    workplaceType = "hybrid";
    rule = "hybrid_keyword";
  } else if (REMOTE_PATTERN.test(lower)) {
    workplaceType = "remote";
    rule = "remote_keyword";
  } else if (ONSITE_PATTERN.test(lower)) {
    workplaceType = "onsite";
    rule = "onsite_keyword";
  }

  const usSignal = US_PATTERN.test(lower);
  const nonUsSignal = hasNonUsPlace(lower);
  const state =
    findStateCode(original) ?? findStateName(lower) ?? findCity(lower);

  let scope: LocationAnalysis["scope"] = "unknown";
  // Explicit US signal (or a resolved state) wins over a non-US mention in
  // the same string ("Remote - US or Canada" → the US option exists).
  if (usSignal || state) scope = "us";
  else if (nonUsSignal) scope = "non_us";

  // A bare city/state with no workplace keyword reads as an office location.
  if (workplaceType === "unknown" && state && !usSignal) {
    workplaceType = "onsite";
    rule = "city_or_state_only";
  }

  let confidence = 0.5;
  if (scope !== "unknown" && workplaceType !== "unknown") confidence = 0.9;
  else if (scope !== "unknown" || workplaceType !== "unknown") confidence = 0.7;

  return { workplaceType, scope, state, confidence, rule };
}

// ---------------------------------------------------------------------------
// Eligibility mapping (§7)
// ---------------------------------------------------------------------------

const ELIGIBILITY_RANK: Record<LocationEligibility, number> = {
  eligible: 4,
  soft: 3,
  exceptional_only: 2,
  ineligible: 1,
  unknown: 0,
};

export function mapEligibility(
  workplaceType: WorkplaceType,
  scope: "us" | "non_us" | "unknown",
  state: string | null,
  policy: FilterPolicy,
): LocationEligibility | null {
  if (scope === "non_us") return policy.location.nonUs;
  if (workplaceType === "remote") {
    // Remote with no explicit region: treat as remote-US (US-centric
    // watchlist); the per-location confidence reflects the assumption.
    return policy.location.remoteUs;
  }
  if (scope === "us") {
    if (state) {
      return policy.location.hybridOrOnsiteStates[state] ?? policy.location.otherUs;
    }
    return null; // US office, state unresolved — classifier territory
  }
  return null; // nothing to go on
}

// ---------------------------------------------------------------------------
// Rules over the whole job (stage 2)
// ---------------------------------------------------------------------------

/**
 * Residency restrictions stated in the body rather than in a location field.
 *
 * Only the HARD lead is used to attach a flag. A measured pass over the live
 * corpus found the softer "based in X" form is roughly 60% false alarms,
 * because a JD saying "our engineering team is partly based in China" is
 * describing the team, not the candidate, and one such posting is escalated
 * today. Precision matters more than recall here: the model reads the body
 * anyway and records the remote gate itself, so this flag is a nudge, not the
 * decision.
 */
const RESIDENCY_HARD_LEAD =
  /\b(?:must\s+(?:currently\s+)?(?:be\s+)?(?:resid(?:e|ing)|located)\s+in|hiring\s+remotely\s+in|(?:open\s+only|only\s+open)\s+to\s+residents\s+of)\s+(?:the\s+)?((?:[a-z][a-z.]*)(?:[ ,&]+(?:and |or |the )?[a-z][a-z.]*){0,3})/gi;

/** "we are unable to hire in France" is not a residency requirement. */
const RESIDENCY_NEGATION =
  /\b(?:unable|not able|can(?:not|'t)|won'?t|will not|does not|don'?t|excluding|except)\b[^.]{0,70}$/i;

const US_TOKENS = new Set(["us", "usa", "u.s.", "u.s.a", "united states", "america"]);

/**
 * Places named in a hard residency lead, minus any that are simply the US.
 * Returns an empty array when the restriction is to the US itself (which
 * confirms eligibility rather than restricting it) or when negated.
 */
/**
 * Timezone residency ("U.S. West location (Pacific Timezone) required", "must
 * reside in the Eastern time zone"), which the place scan never saw (round
 * three). Only a REQUIRED timezone counts; an overlap preference does not.
 */
const TZ_NAME = "(pacific|mountain|central|eastern)";
const TIMEZONE_RESIDENCY: RegExp[] = [
  new RegExp(String.raw`\b${TZ_NAME}\s+time\s*zone\)?\s+(?:is\s+)?required\b`, "gi"),
  new RegExp(
    String.raw`\bmust\s+(?:currently\s+)?(?:be\s+)?(?:resid(?:e|ing)|live|located|based)\s+in\s+(?:the\s+)?${TZ_NAME}\s+time\s*zone\b`,
    "gi",
  ),
];

export function residencyRestrictions(descriptionHtml: string): string[] {
  const text = stripTags(descriptionHtml.slice(0, 8192));
  const found: string[] = [];
  for (const pattern of TIMEZONE_RESIDENCY) {
    for (const match of text.matchAll(pattern)) {
      const after = text.slice((match.index ?? 0) + match[0].length, (match.index ?? 0) + match[0].length + 20);
      if (/^\s*but\s+not\b/i.test(after)) continue;
      const place = `${match[1].toLowerCase()} timezone`;
      if (!found.includes(place)) found.push(place);
    }
  }
  for (const match of text.matchAll(RESIDENCY_HARD_LEAD)) {
    const before = text.slice(Math.max(0, match.index - 90), match.index);
    if (RESIDENCY_NEGATION.test(before)) continue;
    const candidates = match[1]
      .split(/,|&|\band\b|\bor\b/)
      .map((part) => part.trim().toLowerCase().replace(/^the\s+/, "").replace(/\.$/, ""))
      .filter(Boolean);
    if (candidates.length === 0) continue;
    // A restriction TO the US confirms eligibility rather than restricting it.
    if (candidates.some((place) => US_TOKENS.has(place))) continue;
    // Keep only tokens that actually name a place. The lead phrase runs into
    // the rest of the sentence ("must reside in Canada to be considered"), and
    // a place gate is a far more reliable terminator than punctuation.
    for (const candidate of candidates) {
      const place = knownPlacePrefix(candidate);
      if (place && !found.includes(place)) found.push(place);
    }
  }
  return found;
}

/**
 * The longest leading run of words in `phrase` that names a place we recognise:
 * a non-US country or city, or a US state by name. Null when none does.
 */
function knownPlacePrefix(phrase: string): string | null {
  // The capture can run past a sentence end ("canada. we offer ..."): cut the
  // phrase at the first word that ends a sentence, and drop that punctuation
  // ("Must reside in Canada. We offer" must still flag Canada).
  const words: string[] = [];
  for (const raw of phrase.split(/\s+/).filter(Boolean)) {
    const word = raw.replace(/[.,;:!?)]+$/, "");
    if (word) words.push(word);
    if (word !== raw) break;
  }
  for (let take = Math.min(words.length, 3); take >= 1; take -= 1) {
    const candidate = words.slice(0, take).join(" ");
    if (NON_US_PLACES.has(candidate)) return candidate;
    if (US_STATES[candidate]) return candidate;
  }
  return null;
}

export interface NormalizationInput {
  title: string;
  locations: string[];
  descriptionHtml: string;
  /** Stage-1 structured value from the adapter ("unknown" when absent). */
  workplaceType: WorkplaceType;
  /**
   * Posted salary currency, when the source gave one. A non-USD currency is a
   * job-level non-US signal: a posting paid in EUR, GBP, CAD or SGD whose only
   * US connection is the word "remote" is not a US seat.
   */
  compCurrency?: string | null;
}

export interface RulesOutcome {
  workplaceType: WorkplaceType;
  locationEligibility: LocationEligibility;
  conclusive: boolean;
  confidence: number;
  /**
   * Observations the rules made that the eligibility verdict alone throws
   * away: `multi_region` when both a US and a non-US option were listed, and
   * `residency_restricted` when the body states one. Passed to enrichment as
   * evidence.
   */
  locationFlags?: string[];
  rule: string;
}

function stripTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function applyRules(input: NormalizationInput, policy: FilterPolicy): RulesOutcome {
  const all = input.locations.map(analyzeLocation);

  const locationFlags: string[] = [];
  // A posted salary in a foreign currency settles the country question that
  // "Remote" alone leaves open. Checked BEFORE the remote shortcut in
  // mapEligibility, which is what let a GBP-salaried UK role read as
  // remote-US: an unresolved foreign city yields scope "unknown", and
  // "unknown + remote" was assumed to mean the US.
  const currency = input.compCurrency?.trim().toUpperCase();
  const foreignCurrency = Boolean(currency && currency !== "USD");
  if (foreignCurrency && !all.some((a) => a.scope === "us")) {
    return {
      workplaceType: input.workplaceType,
      locationEligibility: policy.location.nonUs,
      conclusive: true,
      confidence: 0.85,
      rule: `non_usd_currency_${currency?.toLowerCase()}`,
      locationFlags: ["non_us_currency"],
    };
  }
  if (
    all.some((a) => a.scope === "us" || a.state !== null) &&
    all.some((a) => a.scope === "non_us")
  ) {
    locationFlags.push("multi_region");
  }
  for (const place of residencyRestrictions(input.descriptionHtml)) {
    locationFlags.push(`residency_restricted:${place}`);
  }

  // Geo-less workplace keywords ("Hybrid", "In-Office") are modifiers that
  // qualify the other location strings (Cloudflare's location.name works
  // this way, with the real cities in offices) — they set the workplace
  // context but are not themselves candidate locations.
  const isModifier = (a: LocationAnalysis) =>
    a.scope === "unknown" &&
    a.state === null &&
    (a.rule === "hybrid_keyword" || a.rule === "onsite_keyword");
  const modifierWp = all.find(isModifier)?.workplaceType;
  const analyses = all.filter((a) => !isModifier(a));

  // Fold in workplace context (modifier string, else the adapter's stage-1
  // structured value) where a location string carried no signal of its own.
  const contextWp = modifierWp ?? input.workplaceType;
  for (const analysis of analyses) {
    if (analysis.workplaceType === "unknown" && contextWp !== "unknown") {
      analysis.workplaceType = contextWp;
      analysis.rule = analysis.rule === "none" ? "adapter_structured" : analysis.rule;
    } else if (analysis.rule === "city_or_state_only" && contextWp !== "unknown") {
      // Explicit context (a "Hybrid" modifier string or the adapter's
      // structured field) beats the bare-city onsite guess.
      analysis.workplaceType = contextWp;
    }
  }

  // Multiple locations → evaluate each, take the best achievable (§6).
  let best: { eligibility: LocationEligibility; analysis: LocationAnalysis } | null = null;
  let anyInconclusive = analyses.length === 0;
  for (const analysis of analyses) {
    const eligibility = mapEligibility(
      analysis.workplaceType,
      analysis.scope,
      analysis.state,
      policy,
    );
    if (eligibility === null) {
      anyInconclusive = true;
      continue;
    }
    const better =
      !best ||
      ELIGIBILITY_RANK[eligibility] > ELIGIBILITY_RANK[best.eligibility] ||
      // Equal eligibility: prefer the remote option — "Miami, FL" and
      // "Remote (US)" are both eligible, but remote is the truer summary.
      (ELIGIBILITY_RANK[eligibility] === ELIGIBILITY_RANK[best.eligibility] &&
        analysis.workplaceType === "remote" &&
        best.analysis.workplaceType !== "remote");
    if (better) {
      best = { eligibility, analysis };
    }
  }

  // Description scan — only when locations resolved nothing (first ~2KB).
  if (!best) {
    const text = stripTags(input.descriptionHtml.slice(0, 2048)).toLowerCase();
    const remoteInDesc =
      /\b(?:fully remote|remote[- ]first|100% remote|this (?:is a|role is) remote)\b/.test(
        text,
      ) ||
      (input.workplaceType === "remote" && text.length > 0);
    const usInDesc = /\b(?:united states|us[- ]based|u\.s\.)\b/.test(text);
    if (remoteInDesc || input.workplaceType === "remote") {
      return {
        workplaceType: "remote",
        locationEligibility: policy.location.remoteUs,
        conclusive: usInDesc, // remote + explicit US in description: settled
        confidence: usInDesc ? 0.8 : 0.55,
        rule: usInDesc ? "description_remote_us" : "description_remote",
        locationFlags,
      };
    }
    return {
      workplaceType: input.workplaceType,
      locationEligibility: "unknown",
      conclusive: false,
      confidence: 0.3,
      rule: "no_signal",
      locationFlags,
    };
  }

  // Best is ineligible but other locations couldn't be read — a better
  // option might exist; let the classifier look.
  const conclusive = !(
    anyInconclusive && ELIGIBILITY_RANK[best.eligibility] <= ELIGIBILITY_RANK.ineligible
  );

  // Bare "Remote" with no region is an assumption, not a fact.
  const assumedUs =
    best.analysis.workplaceType === "remote" && best.analysis.scope === "unknown";

  return {
    workplaceType: best.analysis.workplaceType,
    locationEligibility: best.eligibility,
    conclusive,
    confidence: assumedUs ? 0.65 : best.analysis.confidence,
    rule: assumedUs ? "bare_remote_assumed_us" : best.analysis.rule,
    locationFlags,
  };
}

// ---------------------------------------------------------------------------
// Full normalization (stage 2 → stage 3 fallback)
// ---------------------------------------------------------------------------

export interface ClassifierVerdict {
  workplaceType: WorkplaceType;
  usEligible: boolean;
  states: string[];
  confidence: number;
}

export type ClassifyFn = (input: {
  title: string;
  locations: string[];
  descriptionText: string;
}) => Promise<ClassifierVerdict | null>;

export interface NormalizationOutcome {
  workplaceType: WorkplaceType;
  locationEligibility: LocationEligibility;
  method: "rules" | "classifier";
  confidence: number;
  rule: string;
  classifierUsed: boolean;
  /** Rules observations passed to enrichment as evidence (see RulesOutcome). */
  locationFlags: string[];
}

export function eligibilityFromVerdict(
  verdict: ClassifierVerdict,
  policy: FilterPolicy,
): LocationEligibility {
  if (!verdict.usEligible) return policy.location.nonUs;
  if (verdict.workplaceType === "remote") return policy.location.remoteUs;
  let best: LocationEligibility = "unknown";
  for (const state of verdict.states) {
    const eligibility =
      policy.location.hybridOrOnsiteStates[state.toUpperCase()] ?? policy.location.otherUs;
    if (ELIGIBILITY_RANK[eligibility] > ELIGIBILITY_RANK[best]) best = eligibility;
  }
  if (best === "unknown") best = policy.location.otherUs;
  return best;
}

// ---------------------------------------------------------------------------
// Non-US title guard (precision-first)
//
// Aggregators (TheirStack) tag a posting's country by the COMPANY's HQ, so a US
// company's Germany role arrives labelled "US" with the real location only in
// the title ("Senior PM - Germany"). The structured-location filter never sees
// the title, so such a job passes as US-remote and can reach the digest.
//
// This guard downgrades a job to the policy's non-US eligibility, but ONLY when
// BOTH gates hold, so it can't over-block genuine US roles:
//   (a) WEAK US basis — no location resolved to a real US state/city (the
//       aggregator-mislabel fingerprint; a bare "US"/"Remote" tag only).
//   (b) UNAMBIGUOUS non-US title tag — a trailing title segment that IS exactly
//       a known non-US place, with NO competing US signal in the tag.
// So "Austin, TX", "US, supporting EMEA", "Global PM", and "…- Latin America
// Expansion" (extra words) all pass through untouched; "…- Germany" is caught.
// ---------------------------------------------------------------------------

const TITLE_TAG_DELIMITERS = /[,;/()•·–—|\-[\]]/;
const TITLE_WORKPLACE_WORDS =
  /\b(?:remote|hybrid|on[- ]?site|in[- ]?office|based|full[- ]?time|part[- ]?time|contract|w2|c2c)\b/g;

/** True when a location string resolves to a concrete US state or US city. */
function hasResolvedUsPlace(locations: string[]): boolean {
  return locations.some((loc) => {
    const original = loc.trim();
    const lower = original.toLowerCase();
    return Boolean(findStateCode(original) || findStateName(lower) || findCity(lower));
  });
}

/**
 * True when the title's trailing tag names an explicit non-US location with no
 * competing US signal. Conservative: a trailing segment must BE (exactly) a
 * known non-US place after stripping workplace qualifiers — so "…- Germany",
 * "(Berlin)", "…- Remote (Europe)" fire, while "…, Payments", "…- Latin America
 * Expansion", and "…- US & Germany" do not.
 */
function titleTagNonUs(title: string): boolean {
  const segments = title
    .toLowerCase()
    .split(TITLE_TAG_DELIMITERS)
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length < 2) return false; // no tag beyond the role itself
  const tail = segments.slice(1);
  if (tail.some((s) => US_PATTERN.test(s))) return false; // competing US signal → abstain
  return tail.some((s) => {
    const cleaned = s.replace(TITLE_WORKPLACE_WORDS, "").replace(/\s+/g, " ").trim();
    return cleaned.length > 0 && NON_US_PLACES.has(cleaned);
  });
}

/**
 * Downgrade to the policy's non-US eligibility when both guard gates hold;
 * otherwise return the outcome unchanged. Never touches an already-ineligible
 * result, and never fires when a real US state/city was resolved.
 */
export function applyNonUsTitleGuard(
  input: NormalizationInput,
  outcome: NormalizationOutcome,
  policy: FilterPolicy,
): NormalizationOutcome {
  if (outcome.locationEligibility === "ineligible") return outcome;
  if (hasResolvedUsPlace(input.locations)) return outcome; // strong US basis — trust it
  if (!titleTagNonUs(input.title)) return outcome;
  return {
    ...outcome,
    locationEligibility: policy.location.nonUs,
    rule: `${outcome.rule}+title_non_us`,
  };
}

export async function normalizeJob(
  input: NormalizationInput,
  policy: FilterPolicy,
  classify?: ClassifyFn,
): Promise<NormalizationOutcome> {
  const rules = applyRules(input, policy);
  let outcome: NormalizationOutcome;

  if (rules.conclusive || !classify) {
    outcome = {
      workplaceType: rules.workplaceType,
      locationEligibility: rules.locationEligibility,
      method: "rules",
      confidence: rules.confidence,
      rule: rules.rule,
      classifierUsed: false,
      locationFlags: rules.locationFlags ?? [],
    };
  } else {
    const verdict = await classify({
      title: input.title,
      locations: input.locations,
      descriptionText: stripTags(input.descriptionHtml.slice(0, 2048)),
    });

    if (!verdict || verdict.confidence < 0.4) {
      // Classifier unavailable (cap, failure) or unsure — keep the rules'
      // best guess, marked low-confidence.
      outcome = {
        workplaceType: rules.workplaceType,
        locationEligibility: rules.locationEligibility,
        method: "rules",
        confidence: Math.min(rules.confidence, 0.4),
        rule: `${rules.rule}+classifier_unavailable`,
        classifierUsed: verdict !== null,
        locationFlags: rules.locationFlags ?? [],
      };
    } else {
      outcome = {
        workplaceType: verdict.workplaceType,
        locationEligibility: eligibilityFromVerdict(verdict, policy),
        method: "classifier",
        confidence: verdict.confidence,
        rule: "classifier",
        classifierUsed: true,
        // The rules' observations survive a classifier override: they are
        // findings about the posting, not an eligibility verdict.
        locationFlags: rules.locationFlags ?? [],
      };
    }
  }

  // Final precision-gated backstop against aggregator country-mislabels.
  return applyNonUsTitleGuard(input, outcome, policy);
}
