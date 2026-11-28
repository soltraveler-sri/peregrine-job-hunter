import type { GateBlock, GateVerdict } from "@/core/scoring-gates";
import type { EnrichmentOutput } from "@/core/types";
import type {
  BandExpectation,
  CaseExpectation,
  ConcreteScoreBand,
  GateExpectation,
} from "./schemas";

export type { ConcreteScoreBand };
export type Route = "instant" | "digest" | "none";

export function scoreToBand(score: number): ConcreteScoreBand {
  if (score <= 3) return "1-3";
  if (score <= 6) return "4-6";
  return "7-10";
}

export function wordCount(value: string): number {
  const words = value.trim().match(/\S+/g);
  return words?.length ?? 0;
}

/** Whether an expectation constrains the band at all (`any` does not). */
export function isBandLabeled(expectation: BandExpectation): boolean {
  return expectation !== "any";
}

export function bandMatches(expectation: BandExpectation, actual: ConcreteScoreBand | null): boolean {
  if (actual === null) return false;
  if (expectation === "any") return true;
  return Array.isArray(expectation) ? expectation.includes(actual) : expectation === actual;
}

export interface ProgrammaticChecks {
  rationaleWordCount: number | null;
  rationaleWithin60Words: boolean;
}

export interface GateCheck {
  field: keyof GateExpectation;
  expected: unknown;
  actual: unknown;
  match: boolean;
}

export interface OutputGrade {
  expectedBand: BandExpectation;
  /** Band of the final score (after the gate policy). */
  actualBand: ConcreteScoreBand | null;
  bandMatch: boolean;
  expectedModelBand: BandExpectation | null;
  actualModelBand: ConcreteScoreBand | null;
  /** Null when the expectation sets no model band. */
  modelBandMatch: boolean | null;
  track: { expected: string | string[] | null; actual: string | null; match: boolean | null };
  dealbreakers: { expected: string[]; actual: string[]; match: boolean };
  gateChecks: GateCheck[];
  route: { expected: Route | null; actual: Route | null; match: boolean | null };
  /** The flags graded: the model's own plus those the gate policy derives. */
  actualFlags: string[];
  missingRequiredFlags: string[];
  presentForbiddenFlags: string[];
  hardFailReasons: string[];
  extractionMatches: {
    companyScale: boolean;
  };
  programmaticChecks: ProgrammaticChecks;
}

/** Compare the listed gate fields; free-text fields are graded on presence. */
export function gradeGates(expected: GateExpectation | undefined, actual: GateBlock | null): GateCheck[] {
  if (!expected) return [];
  return (Object.entries(expected) as Array<[keyof GateExpectation, unknown]>)
    .filter(([, value]) => value !== undefined)
    .map(([field, value]) => {
      const raw = actual ? actual[field] : undefined;
      const actualValue = field === "workforceCut" || field === "saleProcess" ? (actual ? raw !== null : undefined) : raw;
      const match =
        actual !== null &&
        (Array.isArray(value) ? (value as unknown[]).includes(actualValue) : value === actualValue);
      return { field, expected: value, actual: actualValue ?? null, match };
    });
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const left = [...new Set(a)].sort();
  const right = [...new Set(b)].sort();
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

export function gradeEnrichmentOutput(params: {
  expectation: CaseExpectation;
  expectedExtractions: { companyScale: "startup" | "midsize" | "large" | "unknown" };
  output: EnrichmentOutput | null;
  /** The gate policy's verdict on the output; null when there is no output. */
  verdict: GateVerdict | null;
  route: Route | null;
}): OutputGrade {
  const { expectation, output, verdict } = params;
  const actualFlags = output ? [...new Set([...output.flags, ...(verdict?.derivedFlags ?? [])])] : [];
  const missingRequiredFlags = expectation.requiredFlags.filter((flag) => !actualFlags.includes(flag));
  const presentForbiddenFlags = expectation.forbiddenFlags.filter((flag) => actualFlags.includes(flag));
  const hardFailReasons = [
    ...(output ? [] : ["enrichment_output_missing"]),
    ...missingRequiredFlags.map((flag) => `missing_required_flag:${flag}`),
    ...presentForbiddenFlags.map((flag) => `present_forbidden_flag:${flag}`),
  ];
  const finalScore = verdict?.score ?? null;
  const actualBand = finalScore === null ? null : scoreToBand(finalScore);
  const actualModelBand = output ? scoreToBand(output.score) : null;
  const actualTrack = verdict?.track ?? output?.track ?? null;
  const expectedTrack = expectation.track ?? null;
  const actualDealbreakers = output?.dealbreakersHit ?? [];
  return {
    expectedBand: expectation.band,
    actualBand,
    bandMatch: bandMatches(expectation.band, actualBand),
    expectedModelBand: expectation.modelBand ?? null,
    actualModelBand,
    modelBandMatch: expectation.modelBand ? bandMatches(expectation.modelBand, actualModelBand) : null,
    track: {
      expected: expectedTrack,
      actual: actualTrack,
      match:
        expectedTrack === null
          ? null
          : actualTrack !== null &&
            (Array.isArray(expectedTrack) ? expectedTrack.includes(actualTrack) : expectedTrack === actualTrack),
    },
    dealbreakers: {
      expected: expectation.dealbreakers,
      actual: actualDealbreakers,
      match: output !== null && sameSet(expectation.dealbreakers, actualDealbreakers),
    },
    gateChecks: gradeGates(expectation.gates, output?.gates ?? null),
    route: {
      expected: expectation.route ?? null,
      actual: params.route,
      match: expectation.route ? params.route === expectation.route : null,
    },
    actualFlags,
    missingRequiredFlags,
    presentForbiddenFlags,
    hardFailReasons,
    extractionMatches: {
      companyScale: output?.companyScale === params.expectedExtractions.companyScale,
    },
    programmaticChecks: {
      rationaleWordCount: output ? wordCount(output.rationale) : null,
      rationaleWithin60Words: output ? wordCount(output.rationale) <= 60 : false,
    },
  };
}

export function reliabilitySummary(scores: number[]): {
  min: number | null;
  max: number | null;
  modalBand: ConcreteScoreBand | null;
  bandFlip: boolean;
} {
  if (scores.length === 0) return { min: null, max: null, modalBand: null, bandFlip: false };
  const bands = scores.map(scoreToBand);
  const counts = new Map<ConcreteScoreBand, number>();
  for (const band of bands) counts.set(band, (counts.get(band) ?? 0) + 1);
  const modalBand = [...counts.entries()].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  )[0][0];
  return {
    min: Math.min(...scores),
    max: Math.max(...scores),
    modalBand,
    bandFlip: new Set(bands).size > 1,
  };
}
