import { describe, expect, it } from "vitest";
import { detectEmploymentTerms } from "./employment-terms";

describe("detectEmploymentTerms", () => {
  it("names stated weekly hours, contract wording and a contingent employment type", () => {
    expect(
      detectEmploymentTerms({ title: "ML Engineer (Contract)", descriptionHtml: "<p>20-30 hours per week</p>", employmentType: "contract" }),
    ).toEqual(["hours_stated:20-30", "fixed_term", "employment_type:contract"]);
    expect(detectEmploymentTerms({ title: "Data Scientist", descriptionHtml: "<p>6-month fixed-term contract, about 25 hours a week</p>" })).toEqual([
      "hours_stated:25",
      "fixed_term",
    ]);
  });

  it("stays silent on an ordinary full-time posting", () => {
    expect(detectEmploymentTerms({ title: "Senior Data Scientist", descriptionHtml: "<p>Join our team.</p>", employmentType: "full_time" })).toEqual([]);
  });
});
