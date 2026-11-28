import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { CompanyRecord } from "@/db/schema";
import { greenhouseAdapter } from "@/adapters/greenhouse";
import { leverAdapter } from "@/adapters/lever";
import { ashbyAdapter } from "@/adapters/ashby";
import { breezyAdapter } from "@/adapters/breezy";
import { smartrecruitersAdapter } from "@/adapters/smartrecruiters";
import type { BoardAdapter } from "@/adapters/types";
import { applyRules } from "./normalize";
import { ILLUSTRATIVE_POLICY } from "./testing/policies";

/**
 * Hand-labeled subset (PR-2): ~30 fixture jobs labeled with the expected
 * rules outcome, including genuinely ambiguous ones marked
 * classifierNeeded — those must come out of the rules stage inconclusive.
 */

interface LabeledJob {
  ats: string;
  slug: string;
  jobId: string;
  note: string;
  expect: {
    eligibility?: string;
    workplaceType?: string;
    classifierNeeded?: boolean;
  };
}

const labels: LabeledJob[] = JSON.parse(readFileSync("fixtures/labeled-jobs.json", "utf8"));

const adapters: Record<string, BoardAdapter> = {
  greenhouse: greenhouseAdapter,
  lever: leverAdapter,
  ashby: ashbyAdapter,
  breezy: breezyAdapter,
  smartrecruiters: smartrecruitersAdapter,
};

const company = {
  id: "11111111-1111-1111-1111-111111111111",
  name: "Fixture Co",
  atsSlug: "fixture",
} as CompanyRecord;

function findRaw(ats: string, slug: string, jobId: string): unknown {
  const data = JSON.parse(readFileSync(`fixtures/${ats}/${slug}.json`, "utf8"));
  const jobs: Array<{ id: unknown }> =
    ats === "lever" || ats === "breezy" ? data : ats === "smartrecruiters" ? data.content : data.jobs;
  const job = jobs.find((j) => String(j.id) === jobId);
  if (!job) throw new Error(`labeled job not in fixture: ${ats}/${slug} ${jobId}`);
  return job;
}

describe("rules normalization against hand labels", () => {
  it("has labels spanning all board ATSes", () => {
    const atses = new Set(labels.map((l) => l.ats));
    expect(atses).toEqual(
      new Set(["greenhouse", "lever", "ashby", "breezy", "smartrecruiters"]),
    );
    expect(labels.length).toBeGreaterThanOrEqual(25);
  });

  it.each(labels.map((l) => [`${l.ats}/${l.slug} ${l.jobId} — ${l.note}`, l] as const))(
    "%s",
    (_name, label) => {
      const raw = findRaw(label.ats, label.slug, label.jobId);
      const draft = adapters[label.ats].normalize(raw, company);
      const outcome = applyRules(draft, ILLUSTRATIVE_POLICY);

      if (label.expect.classifierNeeded) {
        expect(outcome.conclusive).toBe(false);
        return;
      }
      expect(outcome.conclusive).toBe(true);
      expect(outcome.locationEligibility).toBe(label.expect.eligibility);
      if (label.expect.workplaceType) {
        expect(outcome.workplaceType).toBe(label.expect.workplaceType);
      }
    },
  );
});
