import type { EnrichmentOutput } from "@/core/types";
import type { CaseExpectation, ScoreBand } from "./schemas";

export type ConcreteScoreBand = Exclude<ScoreBand, "any">;

export function scoreToBand(score: number): ConcreteScoreBand {
  if (score <= 3) return "1-3";
  if (score <= 6) return "4-6";
  return "7-10";
}

export function wordCount(value: string): number {
  const words = value.trim().match(/\S+/g);
  return words?.length ?? 0;
}

export interface ProgrammaticChecks {
  rationaleWordCount: number | null;
  rationaleWithin60Words: boolean;
}

export interface OutputGrade {
  expectedBand: ScoreBand;
  actualBand: ConcreteScoreBand | null;
  bandMatch: boolean;
  missingRequiredFlags: string[];
  presentForbiddenFlags: string[];
  hardFailReasons: string[];
  extractionMatches: {
    minPmYearsRequired: boolean;
    companyScale: boolean;
  };
  programmaticChecks: ProgrammaticChecks;
}

export function gradeEnrichmentOutput(
  expectation: CaseExpectation,
  expectedExtractions: {
    minPmYearsRequired: number | null;
    companyScale: "startup" | "midsize" | "large" | "unknown";
  },
  output: EnrichmentOutput | null,
): OutputGrade {
  const actualFlags = output?.flags ?? [];
  const missingRequiredFlags = expectation.requiredFlags.filter(
    (flag) => !actualFlags.includes(flag),
  );
  const presentForbiddenFlags = expectation.forbiddenFlags.filter((flag) =>
    actualFlags.includes(flag),
  );
  const hardFailReasons = [
    ...(output ? [] : ["enrichment_output_missing"]),
    ...missingRequiredFlags.map((flag) => `missing_required_flag:${flag}`),
    ...presentForbiddenFlags.map((flag) => `present_forbidden_flag:${flag}`),
  ];
  const actualBand = output ? scoreToBand(output.score) : null;
  return {
    expectedBand: expectation.band,
    actualBand,
    bandMatch:
      actualBand !== null && (expectation.band === "any" || expectation.band === actualBand),
    missingRequiredFlags,
    presentForbiddenFlags,
    hardFailReasons,
    extractionMatches: {
      minPmYearsRequired: output?.minPmYearsRequired === expectedExtractions.minPmYearsRequired,
      companyScale: output?.companyScale === expectedExtractions.companyScale,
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
