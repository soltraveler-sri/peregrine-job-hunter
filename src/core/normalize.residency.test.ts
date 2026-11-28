import { describe, expect, it } from "vitest";
import { residencyRestrictions } from "./normalize";

/** Two residency-scan edge cases, probed. */
describe("residency scan", () => {
  it("still flags a place at the very end of the text", () => {
    expect(residencyRestrictions("<p>Must reside in Canada.</p>")).toEqual(["canada"]);
  });

  it("flags a place followed by a period and more text (the defect)", () => {
    expect(
      residencyRestrictions("<p>Hiring remotely in Canada. Must reside in Canada. We offer great benefits.</p>"),
    ).toEqual(["canada"]);
  });

  it.each([
    ["U.S. West location (Pacific Timezone) required.", "pacific timezone"],
    ["Candidates must reside in the Eastern time zone.", "eastern timezone"],
    ["Central Time Zone is required for this role.", "central timezone"],
  ])("flags timezone residency: %s", (text, flag) => {
    expect(residencyRestrictions(`<p>${text}</p>`)).toContain(flag);
  });

  it("does not flag a timezone overlap preference", () => {
    expect(residencyRestrictions("<p>Overlap with EST hours preferred.</p>")).toEqual([]);
    expect(residencyRestrictions("<p>Pacific time zone preferred but not required.</p>")).toEqual([]);
  });

  it("still ignores a restriction to the US itself", () => {
    expect(residencyRestrictions("<p>Must reside in the United States. Benefits.</p>")).toEqual([]);
  });
});
